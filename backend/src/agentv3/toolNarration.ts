// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {decodeRuntimeToolResult, readRuntimeToolResultFacts, isPolicyRefusalResult} from '../agentRuntime/runtimeToolResult';
import { normalizeWaitChainSelectors } from '../services/criticalPathSelectors';
import { waitClassText } from '../services/criticalPathText';
import { KNOWLEDGE_REFUSAL_ACTIONS, KNOWLEDGE_TOOL_NAMES, knowledgeResultShape } from '../services/knowledge/knowledgeTools';
import { DEFAULT_OUTPUT_LANGUAGE, localize, type OutputLanguage } from './outputLanguage';
import {diagnosticLogIdentity} from '../utils/logger';
import type { TracePaneSide, TracePairContext, TraceSource } from './types';

const MCP_PREFIX = 'mcp__smartperfetto__';
const MAX_MESSAGE_CHARS = 220;
const MAX_PLAN_MESSAGE_CHARS = 560;
const MAX_SQL_MESSAGE_CHARS = 300;

export interface ToolNarrationOptions {
  tracePairContext?: TracePairContext;
  /** Narrate execution without model-authored arguments or private locators. */
  privateContext?: boolean;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : {};
    } catch {
      return {};
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** A positive integer a model may send as a number or a decimal string, as text. */
function readPositiveInteger(value: unknown): string {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? String(value) : '';
  return typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value.trim()) ? value.trim() : '';
}

/** A numeric selector a model may send as a number or a decimal string. */
function readIdentifier(value: unknown, label: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) return `${label} ${value}`;
  const text = readString(value);
  return text ? `${label} ${text}` : '';
}

function flatten(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function shorten(value: string, max = MAX_MESSAGE_CHARS): string {
  const flat = flatten(value);
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function shortToolName(toolName: string): string {
  const cleaned = toolName.startsWith(MCP_PREFIX)
    ? toolName.slice(MCP_PREFIX.length)
    : toolName;
  return cleaned.replace(/^smartperfetto__/, '');
}

function normalizeTraceSource(value: string): TraceSource {
  return value === 'reference' ? 'reference' : 'current';
}

function tracePaneLabel(side: TracePaneSide, language: OutputLanguage): string {
  switch (side) {
    case 'left':
      return localize(language, '左侧', 'left pane');
    case 'right':
      return localize(language, '右侧', 'right pane');
    case 'top':
      return localize(language, '上方', 'top pane');
    case 'bottom':
      return localize(language, '下方', 'bottom pane');
  }
}

function traceRoleLabel(traceSide: TraceSource, language: OutputLanguage): string {
  return traceSide === 'reference'
    ? localize(language, '对比 Trace', 'comparison trace')
    : localize(language, '基线 Trace', 'baseline trace');
}

function comparisonTraceLabel(
  traceSide: TraceSource,
  language: OutputLanguage,
  options: ToolNarrationOptions,
): string {
  const pane = options.tracePairContext?.panes.find(item => item.traceSide === traceSide);
  const role = traceRoleLabel(traceSide, language);
  return pane ? `${tracePaneLabel(pane.side, language)}/${role}` : role;
}

function parseArray(value: unknown): Record<string, unknown>[] {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed)
        ? parsed.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) as Record<string, unknown>[]
        : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(value)
    ? value.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) as Record<string, unknown>[]
    : [];
}

function paramSummary(params: unknown): string {
  const paramRecord = asRecord(params);
  const entries = Object.entries(paramRecord)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .slice(0, 4)
    .map(([key, value]) => {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        return `${key}=${String(value)}`;
      }
      return key;
    });
  return entries.join(', ');
}

function phaseSummary(phases: Record<string, unknown>[]): string {
  const conclusionPhases = phases.filter(isConclusionLikePhase);
  const orderedPhases = conclusionPhases.length > 0
    ? [
        ...phases.filter(phase => !isConclusionLikePhase(phase)),
        ...conclusionPhases,
      ]
    : phases;

  return orderedPhases
    .map((phase) => {
      const id = readString(phase.id);
      const name = readString(phase.name);
      const goal = readString(phase.goal);
      const label = [id, name].filter(Boolean).join(' ');
      return goal ? `${label || '阶段'}: ${goal}` : (label || '阶段');
    })
    .filter(Boolean)
    .join('；');
}

function isConclusionLikePhase(phase: Record<string, unknown>): boolean {
  const text = [
    readString(phase.id),
    readString(phase.name),
    readString(phase.goal),
  ].join(' ').toLowerCase();
  return /(综合结论|最终结论|结论输出|输出结论|输出最终报告|最终报告|综合报告|final conclusion|conclusion|final report|write final answer)/i
    .test(text);
}

function leadingSqlComment(sql: string): string {
  const lines = sql
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const comments: string[] = [];
  for (const line of lines) {
    const match = line.match(/^--\s*(.+)$/);
    if (!match) break;
    comments.push(match[1].trim());
  }
  return comments.join('；');
}

function quotedSqlTerms(sql: string, max = 3): string[] {
  const terms = new Set<string>();
  const pattern = /\b(?:GLOB|LIKE|=)\s*'([^']{2,80})'/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(sql)) && terms.size < max) {
    const cleaned = match[1].replace(/[*%]/g, '').trim();
    if (cleaned) terms.add(cleaned);
  }
  return [...terms];
}

function sqlIntent(sql: string, language: OutputLanguage): string {
  const comment = leadingSqlComment(sql);
  if (comment) return comment;

  const lower = sql.toLowerCase();
  const terms = quotedSqlTerms(sql);
  const termText = terms.length > 0
    ? localize(language, `（过滤: ${terms.join(', ')}）`, ` (filters: ${terms.join(', ')})`)
    : '';

  if (/actual_frame_timeline_slice/.test(lower) &&
    /min\s*\(\s*ts\s*\)/.test(lower) &&
    /max\s*\(\s*ts\s*\+\s*dur\s*\)/.test(lower)) {
    return localize(language, '获取 FrameTimeline 的 Trace 时间边界和帧数量', 'get FrameTimeline trace time bounds and frame count');
  }
  if (/actual_frame_timeline|expected_frame_timeline/.test(lower) && /jank/.test(lower)) {
    return localize(language, `统计帧耗时、掉帧类型和 FrameTimeline 证据${termText}`, `summarize frame duration, jank type, and FrameTimeline evidence${termText}`);
  }
  if (/\bthread_state\b/.test(lower)) {
    return localize(language, `验证目标时间窗内线程 Running/Sleeping/IO 等状态分布${termText}`, `verify thread-state distribution such as Running/Sleeping/IO in the target window${termText}`);
  }
  if (/\bthread_slice\b|\bslice\b/.test(lower) && /webview|chromium|v8|crrenderermain|parsehtml|layout|drawgl/.test(lower)) {
    return localize(language, `验证 WebView/Chromium/V8 相关 slice 耗时和线程归属${termText}`, `verify WebView/Chromium/V8 slice duration and thread ownership${termText}`);
  }
  if (/\bthread_slice\b/.test(lower) && /self_dur|dur|order\s+by/.test(lower)) {
    return localize(language, `定位目标线程或进程内的热点 slice 耗时${termText}`, `find hot slice durations in the target thread or process${termText}`);
  }
  if (/\bsched_slice\b|\bcpu_counter_track\b|\bcounter\b/.test(lower)) {
    return localize(language, `验证 CPU 调度、频率或计数器数据${termText}`, `verify CPU scheduling, frequency, or counter data${termText}`);
  }

  const hint = sqlTableHint(sql, language);
  return hint
    ? localize(language, `查询 ${hint} 来验证具体数据${termText}`, `query ${hint} to verify specific data${termText}`)
    : localize(language, '补充验证 Skill 未直接覆盖的数据', 'verify data not directly covered by a Skill');
}

function sqlTableHint(sql: string, language: OutputLanguage): string {
  const tableMatch = sql.match(/\bfrom\s+([a-zA-Z0-9_]+)/i);
  const table = tableMatch?.[1] || '';
  const tableHints: Record<string, { zh: string; en: string }> = {
    actual_frame_timeline_slice: { zh: '实际帧时间线', en: 'actual frame timeline' },
    actual_frame_timeline_event: { zh: '实际帧时间线', en: 'actual frame timeline' },
    expected_frame_timeline_event: { zh: '预期帧时间线', en: 'expected frame timeline' },
    frame_slice: { zh: '帧 Slice', en: 'frame slices' },
    slice: { zh: 'Trace Slice', en: 'trace slices' },
    thread_state: { zh: '线程状态', en: 'thread states' },
    thread: { zh: '线程信息', en: 'thread metadata' },
    process: { zh: '进程信息', en: 'process metadata' },
    counter: { zh: '计数器', en: 'counters' },
    sched_slice: { zh: 'CPU 调度', en: 'CPU scheduling' },
    android_launches: { zh: '应用启动', en: 'app launches' },
    android_app_process_starts: { zh: '进程启动', en: 'process starts' },
    cpu_counter_track: { zh: 'CPU 频率', en: 'CPU frequency' },
    gpu_counter_track: { zh: 'GPU 频率', en: 'GPU frequency' },
    memory_counter: { zh: '内存计数', en: 'memory counters' },
    android_binder_transaction: { zh: 'Binder 事务', en: 'Binder transactions' },
  };
  const hint = tableHints[table]
    ? localize(language, tableHints[table].zh, tableHints[table].en)
    : table;
  return hint;
}

function skillPurpose(skillId: string, language: OutputLanguage): string {
  const id = skillId.toLowerCase();
  const exact: Record<string, { zh: string; en: string }> = {
    startup_analysis: {
      zh: '定位启动事件、阶段耗时和候选慢点',
      en: 'identify launch events, phase timing, and slow candidates',
    },
    startup_detail: {
      zh: '下钻单次启动的主线程、调度和阻塞细节',
      en: 'drill into one launch with main-thread, scheduling, and blocking details',
    },
    startup_slow_reasons: {
      zh: '验证启动慢的可疑原因',
      en: 'check likely causes of slow startup',
    },
    scrolling_analysis: {
      zh: '统计滑动会话、帧率、掉帧帧和卡顿分布',
      en: 'summarize scroll sessions, frame rate, jank frames, and jank distribution',
    },
    jank_frame_detail: {
      zh: '下钻单帧卡顿的执行链路和根因线索',
      en: 'drill into one janky frame and its root-cause clues',
    },
    frame_blocking_calls: {
      zh: '检查卡顿帧内与主线程/渲染线程重叠的阻塞调用',
      en: 'inspect blocking calls overlapping the UI and render threads in janky frames',
    },
    lock_binder_wait: {
      zh: '下钻主线程锁等待、Binder 等待和唤醒链证据',
      en: 'drill into main-thread lock waits, Binder waits, and waker-chain evidence',
    },
    frame_production_gap: {
      zh: '检测帧生产链路缺口，确认 UI、RenderThread 或 SF 哪一段没有产出帧',
      en: 'detect frame production gaps and localize whether UI, RenderThread, or SF missed output',
    },
    batch_frame_root_cause: {
      zh: '批量分类掉帧根因，统计各 reason_code 占比和代表帧',
      en: 'classify janky-frame root causes in bulk and summarize reason-code distribution',
    },
    process_identity_resolver: {
      zh: '确认目标进程/包名，避免查错进程',
      en: 'resolve the target process/package to avoid querying the wrong process',
    },
  };
  if (exact[id]) return localize(language, exact[id].zh, exact[id].en);

  const patternHints: Array<[RegExp, { zh: string; en: string }]> = [
    [/binder/, { zh: '分析 Binder 调用、阻塞和跨进程延迟', en: 'analyze Binder calls, blocking, and IPC latency' }],
    [/sched|cpu/, { zh: '分析 CPU 调度、Runnable 等待和大小核分配', en: 'analyze CPU scheduling, runnable waits, and core placement' }],
    [/memory|lmk|gc/, { zh: '分析内存、GC 或 LMK 压力', en: 'analyze memory, GC, or LMK pressure' }],
    [/(^|_)(io|file|database)(_|$)/, { zh: '分析 I/O、文件或数据库耗时', en: 'analyze I/O, file, or database latency' }],
    [/thermal|power|battery|wattson/, { zh: '分析温度、功耗或电池相关证据', en: 'analyze thermal, power, or battery evidence' }],
    [/frame|jank|scroll|choreographer/, { zh: '分析帧渲染和卡顿相关证据', en: 'analyze frame rendering and jank evidence' }],
  ];
  for (const [pattern, text] of patternHints) {
    if (pattern.test(id)) return localize(language, text.zh, text.en);
  }
  return localize(language, '获取结构化证据，支撑后续诊断', 'collect structured evidence for the diagnosis');
}

export function formatToolCallNarration(
  rawToolName: string,
  rawArgs: unknown,
  language: OutputLanguage = DEFAULT_OUTPUT_LANGUAGE,
  options: ToolNarrationOptions = {},
): string {
  const toolName = shortToolName(readString(rawToolName) || 'unknown');
  const args = options.privateContext ? {} : asRecord(rawArgs);

  switch (toolName) {
    case 'read_session_history':
      return localize(language, '回查本次会话的历史结论与未完成项',
        'Review earlier conclusions and open questions in this conversation');
    case 'submit_plan': {
      const objective = readString(args.objective);
      const phases = parseArray(args.phases);
      const summary = phaseSummary(phases);
      const detail = summary || objective;
      return shorten(detail
        ? localize(language, `制定分析计划：${detail}`, `Create analysis plan: ${detail}`)
        : localize(language, '制定分析计划：明确要收集的证据和验证顺序', 'Create analysis plan: define evidence and validation order'),
      MAX_PLAN_MESSAGE_CHARS);
    }
    case 'update_plan_phase': {
      if (options.privateContext) return localize(language, '更新当前分析阶段的状态', 'Update the current analysis phase');
      const phaseId = readString(args.phaseId || args.id) || 'phase';
      const status = readString(args.status) || readString(args.state) || 'updated';
      const summary = readString(args.summary || args.evidence || args.evidenceSummary);
      return shorten(summary
        ? localize(language, `推进计划阶段 ${phaseId} -> ${status}：${summary}`, `Update plan phase ${phaseId} -> ${status}: ${summary}`)
        : localize(language, `推进计划阶段 ${phaseId} -> ${status}`, `Update plan phase ${phaseId} -> ${status}`));
    }
    case 'revise_plan': {
      const phases = parseArray(args.updatedPhases || args.phases);
      const summary = phaseSummary(phases);
      const reason = readString(args.reason);
      return shorten(summary || reason
        ? localize(language, `修订分析计划：${summary || reason}`, `Revise analysis plan: ${summary || reason}`)
        : localize(language, '修订分析计划：根据已发现证据调整后续步骤', 'Revise analysis plan: adjust next steps based on evidence'));
    }
    case 'invoke_skill': {
      if (options.privateContext) return localize(language, '运行分析 Skill，采集 Trace 证据', 'Run an analysis Skill to collect trace evidence');
      const skillId = readString(args.skillId) || readString(args.skill) || 'unknown_skill';
      const purpose = skillPurpose(skillId, language);
      const params = paramSummary(args.params);
      const paramsText = params
        ? localize(language, `；参数：${params}`, `; params: ${params}`)
        : '';
      return shorten(localize(
        language,
        `调用 Skill ${skillId}：${purpose}${paramsText}`,
        `Run Skill ${skillId}: ${purpose}${paramsText}`,
      ));
    }
    case 'execute_sql': {
      const sql = readString(args.sql);
      const intent = sqlIntent(sql, language);
      return shorten(localize(language, `执行 SQL：${intent}`, `Run SQL: ${intent}`), MAX_SQL_MESSAGE_CHARS);
    }
    case 'execute_sql_on': {
      const trace = normalizeTraceSource(readString(args.trace) || readString(args.traceSide));
      const sql = readString(args.sql);
      const intent = sqlIntent(sql, language);
      if (args.trace === 'both') {
        return shorten(localize(language, `对比两侧分组数据：${intent}`,
          `Compare groups on both traces: ${intent}`), MAX_SQL_MESSAGE_CHARS);
      }
      const traceLabel = comparisonTraceLabel(trace, language, options);
      return shorten(
        localize(language, `执行对比 SQL：在${traceLabel}${intent}，验证两条 Trace 的差异`, `Run comparison SQL on the ${traceLabel}: ${intent}; verify trace differences`),
        MAX_SQL_MESSAGE_CHARS,
      );
    }
    case 'compare_skill': {
      const skillId = readString(args.skillId) || readString(args.skill) || 'unknown_skill';
      const purpose = skillPurpose(skillId, language);
      const params = paramSummary(args.params);
      const paramsText = params
        ? localize(language, `；参数：${params}`, `; params: ${params}`)
        : '';
      const currentTraceLabel = comparisonTraceLabel('current', language, options);
      const referenceTraceLabel = comparisonTraceLabel('reference', language, options);
      return shorten(localize(
        language,
        `对比 Skill ${skillId}：在 ${currentTraceLabel} 和 ${referenceTraceLabel} 上同时${purpose}${paramsText}`,
        `Compare Skill ${skillId}: ${purpose} on both ${currentTraceLabel} and ${referenceTraceLabel}${paramsText}`,
      ));
    }
    case 'get_comparison_context':
      return localize(
        language,
        '读取对比上下文：确认基线 Trace 和对比 Trace 的应用、设备和能力是否可比',
        'Read comparison context: check app, device, and capability alignment for both traces',
      );
    case 'resolve_hypothesis': {
      const status = readString(args.status) || readString(args.resolution);
      const evidence = readString(args.evidence || args.reason || args.summary);
      return shorten(evidence
        ? localize(language, `收敛假设为 ${status || 'resolved'}：${evidence}`, `Resolve hypothesis as ${status || 'resolved'}: ${evidence}`)
        : localize(language, `收敛假设为 ${status || 'resolved'}：根据已收集证据更新判断`, `Resolve hypothesis as ${status || 'resolved'}: update judgment from collected evidence`));
    }
    case 'flag_uncertainty': {
      const reason = readString(args.reason || args.description);
      return shorten(reason
        ? localize(language, `标记不确定性：${reason}`, `Flag uncertainty: ${reason}`)
        : localize(language, '标记不确定性：说明当前结论还缺哪类证据', 'Flag uncertainty: note which evidence is still missing'));
    }
    case 'fetch_artifact': {
      const artifactId = readString(args.artifactId || args.id) || '?';
      const detail = readString(args.detail || args.level) || 'rows';
      const purpose = readString(args.purpose || args.reason || args.why);
      return shorten(purpose
        ? localize(
          language,
          `读取 artifact ${artifactId} 的 ${detail} 详情：${purpose}`,
          `Fetch ${detail} details from artifact ${artifactId}: ${purpose}`,
        )
        : localize(
          language,
          `读取 artifact ${artifactId} 的 ${detail} 详情：核对前面 Skill 生成的完整证据行`,
          `Fetch ${detail} details from artifact ${artifactId}: inspect full evidence rows from a previous Skill`,
        ));
    }
    case 'list_skills':
      return localize(language, '查询可用 Skill 列表：选择合适的数据采集工具', 'List available Skills: choose an evidence collection tool');
    case 'detect_architecture':
      return localize(language, '检测渲染架构：判断后续该按哪条渲染链路分析', 'Detect rendering architecture: choose the rendering pipeline to analyze');
    case 'analyze_wait_chain': {
      // The same reading as the handler: a filled-in `utid: "0"` or
      // `thread_name: ""` names nothing and is not narrated as a target.
      const selectors = normalizeWaitChainSelectors(args);
      const process = readString(selectors.processName);
      const thread = readString(selectors.threadName)
        || (selectors.mainThread ? localize(language, '主线程', 'the main thread') : '');
      const target = [process, thread].filter(Boolean).join(' / ')
        || readIdentifier(selectors.utid, 'utid')
        || readIdentifier(selectors.threadStateId, 'thread_state');
      return shorten(target
        ? localize(
          language,
          `分析等待链：${target} 在该区间在等什么、被谁唤醒`,
          `Analyze wait chain: what ${target} waited on in the window and who woke it`,
        )
        : localize(
          language,
          '分析等待链：确认目标线程在该区间在等什么、被谁唤醒',
          'Analyze wait chain: what the thread waited on in the window and who woke it',
        ));
    }
    case 'lookup_sql_schema': {
      const keyword = readString(args.keyword || args.table || args.query);
      return shorten(keyword
        ? localize(language, `查询 SQL 表结构：${keyword}`, `Look up SQL schema: ${keyword}`)
        : localize(language, '查询 SQL 表结构：确认字段和可用表', 'Look up SQL schema: confirm fields and available tables'));
    }
    case 'write_analysis_note': {
      const section = readString(args.section);
      return shorten(section
        ? localize(language, `记录分析笔记：${section}`, `Write analysis note: ${section}`)
        : localize(language, '记录分析笔记：保留后续结论需要的中间判断', 'Write analysis note: keep an intermediate judgment for the conclusion'));
    }
    case 'query_perfetto_source': {
      const keyword = readString(args.keyword || args.query);
      return shorten(keyword
        ? localize(language, `搜索 Perfetto 源码：${keyword}`, `Search Perfetto source: ${keyword}`)
        : localize(language, '搜索 Perfetto 源码：确认表/函数的官方语义', 'Search Perfetto source: confirm official table/function semantics'));
    }
    case 'lookup_knowledge': {
      const topic = readString(args.topic || args.query || args.keyword);
      return shorten(topic
        ? localize(language, `读取知识库：${topic}，用于校准当前诊断解释`, `Read knowledge base: ${topic} to calibrate the diagnosis`)
        : localize(language, '读取知识库：校准当前诊断解释', 'Read knowledge base: calibrate the current diagnosis'));
    }
    case 'submit_hypothesis': {
      const statement = readString(args.statement);
      return shorten(statement
        ? localize(language, `提出假设：${statement}`, `Propose hypothesis: ${statement}`)
        : localize(language, '提出假设：给出待验证的根因解释', 'Propose hypothesis: state a root cause to verify'));
    }
    case 'search_codebase': {
      const query = readString(args.query);
      return shorten(query
        ? localize(language, `搜索源码：${query}，确认 trace 现象对应的实现`, `Search source: ${query} to find the implementation behind the trace behaviour`)
        : localize(language, '搜索源码：确认 trace 现象对应的实现', 'Search source: find the implementation behind the trace behaviour'));
    }
    case 'locate_trace_anchor': {
      const anchor = readString(args.anchor);
      return shorten(anchor
        ? localize(language, `在源码中定位 trace 名称：${anchor}`, `Locate the trace name in source: ${anchor}`)
        : localize(language, '在源码中定位 trace 名称', 'Locate the trace name in source'));
    }
    case 'find_codebase_files': {
      const pattern = readString(args.pattern);
      return shorten(pattern
        ? localize(language, `查找源码文件：${pattern}`, `Find source files: ${pattern}`)
        : localize(language, '查找源码文件', 'Find source files'));
    }
    case 'read_codebase_file': {
      const filePath = readString(args.file_path || args.filePath);
      const startLine = [args.start_line, args.startLine, args.around_line, args.aroundLine]
        .map(readPositiveInteger).find(Boolean) ?? '';
      const location = filePath
        ? `${filePath}${startLine ? `:${startLine}` : ''}`
        : '';
      return shorten(location
        ? localize(language, `读取源码 ${location}：核对具体实现`, `Read source ${location}: check the actual implementation`)
        : localize(language, '读取源码：核对具体实现', 'Read source: check the actual implementation'));
    }
    case 'query_code_graph': {
      const query = readString(args.query);
      return shorten(query
        ? localize(language, `查询调用关系：${query}`, `Query the call graph: ${query}`)
        : localize(language, '查询调用关系：确认代码路径如何被触发', 'Query the call graph: see how the code path is reached'));
    }
    case 'inspect_code_symbol': {
      const symbol = readString(args.symbol);
      return shorten(symbol
        ? localize(language, `展开符号 ${symbol}：看它的定义和上下游`, `Inspect symbol ${symbol}: definition plus callers and callees`)
        : localize(language, '展开符号：看它的定义和上下游', 'Inspect symbol: definition plus callers and callees'));
    }
    case 'resolve_symbol': {
      const symbol = readString(args.symbol);
      const kind = readString(args.kind);
      const kindText = kind ? localize(language, `（${kind} 域）`, ` (${kind} domain)`) : '';
      return shorten(symbol
        ? localize(language, `解析符号 ${symbol}${kindText}：定位它在源码中的位置`, `Resolve symbol ${symbol}${kindText}: locate it in source`)
        : localize(language, '解析符号：定位它在源码中的位置', 'Resolve symbol: locate it in source'));
    }
    case 'lookup_app_source':
    case 'lookup_aosp_source':
    case 'lookup_kernel_source':
    case 'lookup_oem_sdk': {
      const query = readString(args.query || args.symbol);
      const layer = toolName === 'lookup_kernel_source'
        ? localize(language, '内核', 'kernel')
        : toolName === 'lookup_aosp_source'
          ? localize(language, 'AOSP', 'AOSP')
          : toolName === 'lookup_oem_sdk'
            ? localize(language, '厂商 SDK', 'OEM SDK')
            : localize(language, '应用', 'app');
      return shorten(query
        ? localize(language, `查阅${layer}源码：${query}，确认这段行为的实现机制`, `Look up ${layer} source: ${query} to confirm the mechanism behind this behaviour`)
        : localize(language, `查阅${layer}源码：确认这段行为的实现机制`, `Look up ${layer} source: confirm the mechanism behind this behaviour`));
    }
    case 'propose_patch': {
      const problem = readString(args.problem);
      return shorten(problem
        ? localize(language, `起草修复方案：${problem}`, `Draft a fix: ${problem}`)
        : localize(language, '起草修复方案：把根因转成可落地的改动', 'Draft a fix: turn the root cause into an actionable change'));
    }
    case 'list_codebases':
      return shorten(localize(language, '列出可用源码库：确认哪些实现可以查', 'List available codebases: see which implementations can be inspected'));
    case 'recall_similar_case': {
      const scene = readString(args.scene) || readString(args.cuj);
      return shorten(scene
        ? localize(language, `检索相似历史案例：${scene}，看这类问题以前怎么定位`, `Recall similar past cases: ${scene}, to see how this class of problem was diagnosed before`)
        : localize(language, '检索相似历史案例：看这类问题以前怎么定位', 'Recall similar past cases: see how this class of problem was diagnosed before'));
    }
    case 'recall_similar_result': {
      const snapshotId = readString(args.snapshot_id || args.snapshotId);
      return shorten(snapshotId
        ? localize(language, `对照历史分析结果 ${snapshotId}`, `Compare against past analysis result ${snapshotId}`)
        : localize(language, '对照历史分析结果：看同类 trace 的结论', 'Compare against past analysis results for similar traces'));
    }
    case 'recall_patterns': {
      const keywords = readString(args.keywords);
      return shorten(keywords
        ? localize(language, `回忆已知模式：${keywords}`, `Recall known patterns: ${keywords}`)
        : localize(language, '回忆已知模式：复用以前验证过的判断', 'Recall known patterns: reuse previously validated judgments'));
    }
    case 'recall_project_memory': {
      const tags = readString(args.tags) || readString(args.project_key || args.projectKey);
      return shorten(tags
        ? localize(language, `读取项目记忆：${tags}`, `Read project memory: ${tags}`)
        : localize(language, '读取项目记忆：带上这个项目已知的背景', 'Read project memory: bring in known context for this project'));
    }
    case 'lookup_baseline': {
      const baselineId = readString(args.baseline_id || args.baselineId)
        || readString(args.cuj)
        || readString(args.app_id || args.appId);
      return shorten(baselineId
        ? localize(language, `读取基线 ${baselineId}：判断当前数值是否异常`, `Read baseline ${baselineId}: decide whether the current numbers are abnormal`)
        : localize(language, '读取基线：判断当前数值是否异常', 'Read baseline: decide whether the current numbers are abnormal'));
    }
    case 'compare_baselines': {
      const base = readString(args.base_baseline_id || args.baseBaselineId);
      const candidate = readString(args.candidate_baseline_id || args.candidateBaselineId);
      return shorten(base && candidate
        ? localize(language, `对比基线 ${base} 与 ${candidate}：定位回归`, `Compare baselines ${base} and ${candidate} to locate the regression`)
        : localize(language, '对比基线：定位回归', 'Compare baselines to locate the regression'));
    }
    case 'list_stdlib_modules': {
      const namespace = readString(args.namespace);
      return shorten(namespace
        ? localize(language, `列出 stdlib 模块：${namespace}`, `List stdlib modules: ${namespace}`)
        : localize(language, '列出 stdlib 模块：确认可以直接用的官方能力', 'List stdlib modules: see which official helpers are available'));
    }
    case 'lookup_strategy_detail': {
      const scene = readString(args.scene);
      return shorten(scene
        ? localize(language, `读取 ${scene} 场景方法论：确认这类问题的标准判据`, `Read the ${scene} methodology: confirm the standard criteria for this problem class`)
        : localize(language, '读取场景方法论：确认这类问题的标准判据', 'Read the scene methodology: confirm the standard criteria for this problem class'));
    }
    // Registered only by the standalone public MCP server
    // (bin/smartperfetto-mcp.ts); the analysis server has no such tool.
    case 'lookup_blog_knowledge': {
      const query = readString(args.query);
      return shorten(query
        ? localize(language, `检索外部知识：${query}`, `Search external knowledge: ${query}`)
        : localize(language, '检索外部知识：补充官方文档之外的解释', 'Search external knowledge: add context beyond the official docs'));
    }
    case 'search_knowledge': {
      const query = readString(args.query);
      return shorten(query
        ? localize(language, `检索内部资料：${query}，作为背景依据`, `Search internal knowledge: ${query}, as background`)
        : localize(language, '检索内部资料：作为背景依据', 'Search internal knowledge as background'));
    }
    case 'read_knowledge_section': {
      const part = readPositiveInteger(args.part);
      return part && part !== '1'
        ? localize(language, `继续读取内部资料章节（第 ${part} 段）`, `Continue reading the internal knowledge section (part ${part})`)
        : localize(language, '读取内部资料章节', 'Read the internal knowledge section');
    }
    default:
      if (options.privateContext) return '';
      return shorten(localize(language, `调用工具 ${toolName}`, `Call tool ${toolName}`));
  }
}

export function looksLikeGenericToolMessage(message: string): boolean {
  const text = flatten(message).toLowerCase();
  if (!text) return true;
  return /^调用工具[:：]\s*/.test(text) ||
    /^call tool[:：]\s*/.test(text) ||
    /^调用\s+(mcp__smartperfetto__)?[a-z0-9_]+$/.test(text);
}

// =============================================================================
// Tool result narration
//
// `formatToolCallNarration` explains what a tool call is *for*. This is its
// other half: what the call actually returned. Without it every runtime fell
// back to `summarizeExternalToolResult`, which is a byte truncator rather than
// a summary, so the timeline showed truncated JSON where a sentence belongs.
//
// The input must already be projected for external surfaces. Runtimes call
// `projectToolResultForExternalSurface` before this; narrating a raw MCP result
// would leak private source and knowledge content onto the SSE stream.
// =============================================================================

export interface ToolResultNarrationInput {
  toolName: string;
  /** Arguments of the originating call. Many results do not echo their target. */
  args?: unknown;
  /** Externally projected tool result. Never the raw MCP payload. */
  result: unknown;
  /** Runtime-reported failure, independent of any `success` field in the body. */
  isError?: boolean;
  language?: OutputLanguage;
  /** Only deterministic outcome fields may enter private-run progress. */
  privateContext?: boolean;
  /**
   * The tool's own result, for owner-only narration of source tools (counts,
   * relative file names, line ranges). Strict surfaces never use the text this
   * produces: for a private run they narrate from the projection or a receipt.
   */
  ownerResult?: unknown;
}

/** What a budget stop leads to, shared by the projected refusal and the owner narration. */
const CONTINUE_WITH_SOURCE_EVIDENCE = ['继续使用已取得的源码证据',
  'analysis continues with the source evidence already collected'] as const;
const CONTINUE_WITH_KNOWLEDGE = ['继续使用已取得的资料', 'analysis continues with what was already read'] as const;

/**
 * A refused code-aware source call, in words. The projection keeps only the
 * closed `action_required` token, never the requested path, so the line says
 * why nothing was read without naming what was asked for. Any other refusal
 * keeps its existing narration.
 */
function narrateSourceAccessRefusal(result: unknown, language: OutputLanguage): string | undefined {
  if (!isPolicyRefusalResult(result)) return undefined;
  switch (readString(readToolResultBody(result).action_required)) {
    case 'locate_path_with_search_codebase':
      return localize(language, '该路径不在已注册的源码范围内，未读取',
        'That path is outside the registered source scope; nothing was read');
    case 'retry_search_without_path_prefix':
      return localize(language, '该路径前缀不在已注册的源码范围内，未搜索，不能据此判断源码中没有',
        'That path prefix is outside the registered source scope; nothing was searched, so this is not evidence of absence');
    case 'continue_without_this_path_prefix':
      return localize(language, '该路径前缀已注册但未授权发送给模型，未搜索，不能据此判断源码中没有',
        'That path prefix is registered but not authorized for sending to the model; nothing was searched, so this is not evidence of absence');
    case 'continue_without_this_file':
      return localize(language, '该文件不在发送给模型的授权范围内，未读取正文',
        'That file is outside the grant for sending source to the model; its content was not read');
    case 'continue_with_existing_source_evidence':
      return localize(language, `源码访问已达本次上限，${CONTINUE_WITH_SOURCE_EVIDENCE[0]}`,
        `Source access reached its limit for this run; ${CONTINUE_WITH_SOURCE_EVIDENCE[1]}`);
    case 'continue_without_this_codebase':
      return localize(language, '该代码库未授权把源码发送给模型，未读取',
        'This codebase has no consent to send source to the model; nothing was read');
    case 'use_search_codebase':
      return localize(language, '该代码库没有本轮可用的索引（未建立或已重建），未查询索引，可改用源码搜索',
        'This codebase has no index this run can use (none, or rebuilt since); the index was not queried, so search the source instead');
    case KNOWLEDGE_REFUSAL_ACTIONS.unauthorizedKnowledgeBase:
      return localize(language, '该知识库不在本轮所选范围内，未检索',
        'That knowledge base is not selected for this run; nothing was searched');
    case KNOWLEDGE_REFUSAL_ACTIONS.unknownReference:
      return localize(language, '该引用不是本轮检索返回的，未读取',
        'That reference was not returned by a search in this run; nothing was read');
    case KNOWLEDGE_REFUSAL_ACTIONS.partOutOfRange:
      return localize(language, '请求的分段超出该章节范围，未读取',
        'The requested part is beyond the section; nothing was read');
    case KNOWLEDGE_REFUSAL_ACTIONS.budgetExhausted:
      return localize(language, `内部资料额度已用完，${CONTINUE_WITH_KNOWLEDGE[0]}`,
        `Internal knowledge reached its limit for this run; ${CONTINUE_WITH_KNOWLEDGE[1]}`);
    case KNOWLEDGE_REFUSAL_ACTIONS.evaluationFiltered:
      return localize(language, '该资料在本次评估中被排除，未读取',
        'This material is excluded in this evaluation run; nothing was read');
    default:
      return undefined;
  }
}

function privateToolOutcome(
  input: ToolResultNarrationInput,
  toolName: string,
  body: Record<string, unknown>,
  language: OutputLanguage,
): string {
  if (toolResultIsFailure(input)) {
    return narrateSourceAccessRefusal(input.result, language)
      ?? localize(language, '本次工具执行未完成，正在保留已获取的证据', 'This tool call did not complete; collected evidence is retained');
  }
  const knowledge = narrateKnowledgeProjection(toolName, asRecord(body.knowledge), language);
  if (knowledge !== undefined) return knowledge;
  const sourceRefs = Array.isArray(body.sourceRefs) ? body.sourceRefs : undefined;
  const chunkRefs = Array.isArray(body.chunkRefs) ? body.chunkRefs : undefined;
  const references = sourceRefs ?? chunkRefs;
  if (references && body.outcome === 'success') {
    if (references.length === 0) {
      return localize(language, '本次查询没有返回可用的源码或知识定位', 'This lookup returned no usable source or knowledge references');
    }
    const hasBody = references.some(reference => {
      const record = asRecord(reference);
      return typeof record.snippetLength === 'number' && record.snippetLength > 0;
    });
    return hasBody
      ? localize(language, '已读取授权内容，可与 Trace 证据核对实现', 'Authorized content was read and is available to check against trace evidence')
      : localize(language, '已取得候选源码或知识位置，尚未读取正文', 'Candidate source or knowledge locations are available; their content has not been read');
  }
  if (toolName === 'execute_sql' || toolName === 'execute_sql_on') {
    const rows = readCount(body.totalRows) ?? readCount(body.rowCount) ?? readCount(body.rows);
    return rows === 0 ? localize(language, 'SQL 未查到匹配数据', 'SQL matched no rows') : '';
  }
  if (toolName === 'update_plan_phase' && body.allPhasesComplete === true) {
    return localize(language, '全部计划阶段已完成', 'All plan phases complete');
  }
  return '';
}

/**
 * A knowledge tool's outcome from its projection: counts and part position
 * only, which is all a strict surface may say. Undefined for any other tool.
 */
function narrateKnowledgeProjection(
  toolName: string,
  knowledge: Record<string, unknown>,
  language: OutputLanguage,
): string | undefined {
  if (!KNOWLEDGE_TOOL_NAMES.has(toolName) || Object.keys(knowledge).length === 0) return undefined;
  if (toolName === 'search_knowledge') {
    const count = readCount(knowledge.referenceCount) ?? 0;
    return count === 0
      ? localize(language, '内部资料中没有找到匹配', 'No match in the internal knowledge')
      : localize(language, `找到 ${count} 条内部资料，仅作背景依据`,
        `Found ${count} internal knowledge item${count === 1 ? '' : 's'}, background only`);
  }
  if (knowledge.alreadyDelivered === true) {
    return localize(language, '该资料片段本轮已读过，未重复发送', 'That part was already read in this run; not sent again');
  }
  return localize(language, '已读取内部资料章节，仅作背景依据', 'Read an internal knowledge section, background only') +
    (knowledge.truncated === true ? localize(language, '（额度不足，内容已截断）', ' (cut short by the knowledge budget)') : '');
}

const privateToolResultReceipts = new WeakMap<object, Readonly<{
  toolName: string;
  zh: string;
  en: string;
  isError: boolean;
}>>();

/**
 * Issue a local capability while the intact projected result is still available.
 * The token serializes to an empty object; JSON and model-authored flags cannot
 * recreate the WeakMap identity or supply a narration trusted by the boundary.
 */
export function issuePrivateToolResultNarrationReceipt(input: Pick<ToolResultNarrationInput,
  'toolName' | 'result' | 'isError'>): object | undefined {
  const toolName = shortToolName(readString(input.toolName));
  const body = readToolResultBody(input.result);
  const zh = privateToolOutcome(input, toolName, body, 'zh-CN');
  const en = privateToolOutcome(input, toolName, body, 'en');
  if (!zh && !en) return undefined;
  const token = Object.freeze({});
  privateToolResultReceipts.set(token, Object.freeze({toolName, zh, en, isError: toolResultIsFailure(input)}));
  return token;
}

export function readPrivateToolResultNarrationReceipt(
  token: unknown,
  toolName: string,
  language: OutputLanguage,
): {message: string; isError: boolean} | undefined {
  if (!token || typeof token !== 'object') return undefined;
  const receipt = privateToolResultReceipts.get(token);
  if (!receipt || receipt.toolName !== shortToolName(readString(toolName))) return undefined;
  return {message: language === 'en' ? receipt.en : receipt.zh, isError: receipt.isError};
}

/** Each run budget stop: which budget ran out, and what the analysis continues with. */
const BUDGET_STOPS: ReadonlyMap<string, {subject: readonly [string, string]; next: readonly [string, string]}> = new Map([
  ['source_search_budget_exceeded', {subject: ['本轮源码检索次数已用完', 'This run\'s source searches are used up'],
    next: CONTINUE_WITH_SOURCE_EVIDENCE}],
  ['source_read_budget_exceeded', {subject: ['本轮源码读取次数已用完', 'This run\'s source reads are used up'],
    next: CONTINUE_WITH_SOURCE_EVIDENCE}],
  ['source_locate_budget_exceeded', {subject: ['本轮源码定位次数已用完', 'This run\'s source locates are used up'],
    next: CONTINUE_WITH_SOURCE_EVIDENCE}],
  ['budget_exceeded', {subject: ['本轮源码额度已用完', 'This run\'s source budget is used up'],
    next: CONTINUE_WITH_SOURCE_EVIDENCE}],
  ['knowledge_search_budget_exceeded', {subject: ['本轮内部资料检索次数已用完', 'This run\'s knowledge searches are used up'],
    next: CONTINUE_WITH_KNOWLEDGE}],
  ['knowledge_read_budget_exceeded', {subject: ['本轮内部资料读取次数已用完', 'This run\'s knowledge reads are used up'],
    next: CONTINUE_WITH_KNOWLEDGE}],
  ['knowledge_budget_exceeded', {subject: ['本轮内部资料额度已用完', 'This run\'s knowledge budget is used up'],
    next: CONTINUE_WITH_KNOWLEDGE}],
]);

/** A run budget stop, said as which budget ran out and what happens next, not as an error. */
function narrateBudgetStop(reason: string, language: OutputLanguage): string | undefined {
  const stop = BUDGET_STOPS.get(reason);
  return stop ? localize(language, `${stop.subject[0]}，${stop.next[0]}`, `${stop.subject[1]}; ${stop.next[1]}`)
    : undefined;
}

/** `《Title › Heading》`, from a knowledge reference the owner may see. */
function knowledgeLocation(reference: Record<string, unknown>): string {
  const headings = Array.isArray(reference.headingPath)
    ? reference.headingPath.map(readString).filter(Boolean)
    : [];
  const title = readString(reference.title);
  const path = [title, ...headings.filter(heading => heading !== title)].filter(Boolean).join(' › ');
  return path ? `《${path}》` : '';
}

/**
 * Owner-only narration of a document-collection tool from its own result: how
 * many items came back and from which document, or which section part was
 * read. Undefined falls back to the projection-based narration.
 */
function narrateOwnerKnowledgeResult(
  toolName: string,
  body: Record<string, unknown>,
  language: OutputLanguage,
): string | undefined {
  if (body.success === false) return narrateBudgetStop(readString(body.unsupportedReason), language);
  // Only a result the shared shape check accepts is narrated as a success.
  if (!knowledgeResultShape(toolName, body)) return undefined;
  if (toolName === 'search_knowledge') {
    const hits = Array.isArray(body.hits) ? body.hits : [];
    if (hits.length === 0) return localize(language, '内部资料中没有找到匹配', 'No match in the internal knowledge');
    const first = knowledgeLocation(asRecord(hits[0]));
    return localize(language, `找到 ${hits.length} 条内部资料${first ? `（${first}${hits.length > 1 ? ' 等' : ''}）` : ''}`,
      `Found ${hits.length} internal knowledge item${hits.length === 1 ? '' : 's'}${first ? ` (${first}${hits.length > 1 ? ' and others' : ''})` : ''}`) +
      (body.truncated === true ? localize(language, '，额度不足未全部返回', '; the knowledge budget cut the rest') : '');
  }
  const location = knowledgeLocation(asRecord(body.reference));
  const part = readPositiveInteger(body.part);
  const partCount = readPositiveInteger(body.partCount);
  const position = part && partCount && partCount !== '1'
    ? localize(language, `第 ${part}/${partCount} 段`, `part ${part}/${partCount}`)
    : '';
  if (body.alreadyDelivered === true) {
    return localize(language, `${location || '该段'}${position}本轮已读过，未重复发送`,
      `${location || 'That part'} ${position} was already read in this run; not sent again`.replace(/\s+/g, ' '));
  }
  return localize(language, `读取 ${location}${position}`, `Read ${location} ${position}`.trim()) +
    (body.truncated === true ? localize(language, '（额度不足，已截断）', ' (cut short by the knowledge budget)') : '');
}

const ANCHOR_MATCH_LABELS: Readonly<Record<string, readonly [string, string]>> = {
  trace_call: ['trace 调用点', 'trace call site'],
  constant_definition: ['常量定义', 'constant definition'],
  thread_creation: ['线程创建处', 'thread creation'],
  method_declaration: ['方法声明', 'method declaration'],
  framework_override: ['App 覆写的框架方法', 'app override of the framework hook'],
  template: ['同形字面量', 'same-shape literal'],
  literal: ['字面量', 'literal'],
};

function fileName(filePath: unknown): string {
  return readString(filePath).split('/').pop() ?? '';
}

function sourceFileNames(items: unknown): string[] {
  return Array.isArray(items)
    ? [...new Set(items.map(item => fileName(asRecord(item).filePath)).filter(Boolean))]
    : [];
}

/** `A.kt`, or `A.kt 等 3 个文件` / `A.kt and 2 more files`. */
function fileSummary(names: readonly string[], fileCount: number, language: OutputLanguage): string {
  if (fileCount <= 1) return names[0] ?? '';
  return localize(language, `${names[0]} 等 ${fileCount} 个文件`,
    `${names[0]} and ${fileCount - 1} more file${fileCount - 1 === 1 ? '' : 's'}`);
}

/**
 * Owner-only narration of a source tool from its own result: what was found,
 * where, and whether more exists. Undefined falls back to the shared
 * projection-based narration (refusals, unknown shapes).
 */
function narrateOwnerSourceResult(
  toolName: string,
  body: Record<string, unknown>,
  language: OutputLanguage,
): string | undefined {
  if (body.success === false) return narrateBudgetStop(readString(body.unsupportedReason), language);
  const incomplete = body.coverageComplete === false;
  const incompleteNote = localize(language, '；检索未完整覆盖', '; the search did not cover every file');
  switch (toolName) {
    case 'search_codebase': {
      const matches = Array.isArray(body.matches) ? body.matches : [];
      if (matches.length === 0) {
        if (incomplete) return localize(language, '检索未完整覆盖，结果可能不全', 'The search did not cover every file; results may be missing');
        return body.coverageComplete === true && body.coverageScope !== 'path_prefix'
          ? localize(language, '未找到匹配（已搜索全部授权文件）', 'No match (every authorized file was searched)')
          : localize(language, '在指定范围内未找到匹配', 'No match in the requested scope');
      }
      const names = sourceFileNames(matches);
      const count = readCount(body.totalMatches) ?? matches.length;
      const files = fileSummary(names, readCount(body.fileCount) ?? names.length, language);
      return localize(language, `找到 ${count} 处匹配（${files}）`, `Found ${count} match${count === 1 ? '' : 'es'} (${files})`) +
        (body.moreResults === true ? localize(language, '，还有更多', '; more exist') : '') +
        (incomplete ? incompleteNote : '');
    }
    case 'locate_trace_anchor': {
      const matches = Array.isArray(body.matches) ? body.matches : [];
      const framework = Object.keys(asRecord(body.framework)).length > 0;
      if (matches.length === 0) {
        return framework
          ? localize(language, '该 slice 由框架（AOSP）实现，App 中没有可覆写的方法',
            'This slice is implemented by the framework (AOSP); the app has no override of it')
          : localize(language, '没有定位到对应源码', 'No source location was found for it') +
            (incomplete ? incompleteNote : '');
      }
      const top = asRecord(matches[0]);
      const line = Array.isArray(top.matchLines) ? readPositiveInteger(top.matchLines[0]) : undefined;
      const [zh, en] = ANCHOR_MATCH_LABELS[readString(top.matchedBy)] ?? ANCHOR_MATCH_LABELS.literal!;
      const where = `${fileName(top.filePath)}${line ? `:${line}` : ''}`;
      return localize(language, `定位到 ${where}（${zh}）`, `Located at ${where} (${en})`) +
        (matches.length > 1 ? localize(language, `，另有 ${matches.length - 1} 个候选`,
          `; ${matches.length - 1} more candidate${matches.length === 2 ? '' : 's'}`) : '') +
        (body.ambiguous === true
          ? localize(language, '；多个模块都有候选，未能唯一确定', '; candidates in several modules, not pinned to one') : '') +
        (framework ? localize(language, '；该 slice 由框架实现，这里是 App 的覆写', '; the slice itself is a framework one') : '') +
        (incomplete ? incompleteNote : '');
    }
    case 'read_codebase_file': {
      const reference = asRecord(body.reference);
      const range = asRecord(reference.lineRange);
      const start = readPositiveInteger(range.start);
      const end = readPositiveInteger(range.end);
      const name = fileName(reference.filePath);
      if (!name || !start || !end) return undefined;
      const window = asRecord(body.window);
      const total = readPositiveInteger(window.totalLines);
      const more = readPositiveInteger(window.nextStartLine) !== '';
      return localize(language, `读取 ${name} L${start}–L${end}`, `Read ${name} L${start}–L${end}`) +
        (more && total ? localize(language, `（共 ${total} 行，后面还有）`, ` (of ${total} lines; more follow)`) : '');
    }
    case 'find_codebase_files': {
      const files = Array.isArray(body.files) ? body.files : [];
      if (files.length === 0) return localize(language, '没有找到匹配的文件', 'No matching file');
      const names = sourceFileNames(files);
      return localize(language, `找到 ${files.length} 个文件（${names[0]}${files.length > 1 ? ' 等' : ''}）`,
        `Found ${files.length} files (${names[0]}${files.length > 1 ? ' and others' : ''})`) +
        (body.moreResults === true ? localize(language, '，还有更多', '; more exist') : '') +
        (incomplete ? incompleteNote : '');
    }
    default:
      return undefined;
  }
}

type OwnerNarrator = (toolName: string, body: Record<string, unknown>, language: OutputLanguage) => string | undefined;

/**
 * Tools whose owner view is narrated from their own result (relative names,
 * counts, read ranges). Only private runs have them, and strict surfaces never
 * use this text: they narrate from the projection or the private receipt.
 */
const OWNER_NARRATORS: ReadonlyMap<string, OwnerNarrator> = new Map<string, OwnerNarrator>([
  ...['search_codebase', 'locate_trace_anchor', 'read_codebase_file', 'find_codebase_files']
    .map(name => [name, narrateOwnerSourceResult] as const),
  ...[...KNOWLEDGE_TOOL_NAMES].map(name => [name, narrateOwnerKnowledgeResult] as const),
]);

function readToolResultBody(result: unknown): Record<string, unknown> {
  return decodeRuntimeToolResult(result).body ?? {};
}

function readCount(value: unknown): number | undefined {
  const count = typeof value === 'number'
    ? value
    : Array.isArray(value)
      ? value.length
      : undefined;
  return typeof count === 'number' && Number.isFinite(count) ? count : undefined;
}

function readErrorText(body: Record<string, unknown>): string {
  return readString(body.error) || readString(body.message) || readString(body.reason);
}

/**
 * What an `analyze_wait_chain` refusal asks the model to change, in words. The
 * generic "failed: <code>" line names a code without saying what happens
 * next; each of these is a selector the model fixes, not a broken tool.
 */
function narrateWaitChainRefusal(body: Record<string, unknown>, language: OutputLanguage): string | undefined {
  switch (readString(body.error)) {
    case 'ambiguous_thread_selection':
      return localize(language, '线程选择匹配到多个线程，需要用 tid 或 utid 指定其中一个',
        'The thread selection matched several threads; a tid or utid must pick one');
    case 'no_thread_selector':
      return localize(language, '没有指定要分析的线程，需要给出线程或 thread_state_id',
        'No thread was named; a thread or a thread_state_id is needed');
    case 'thread_not_found':
      return localize(language, '没有找到匹配的线程，需要换一个进程名或线程名',
        'No thread matched; a different process or thread name is needed');
    case 'missing_window':
      return localize(language, '缺少分析区间，需要同时给出 start_ts 和 end_ts',
        'The window is missing; both start_ts and end_ts are needed');
    case 'invalid_window':
    case 'non_positive_duration':
      return localize(language, '区间长度不为正，需要结束时间晚于开始时间',
        'The window has no positive length; end_ts must be after start_ts');
    case 'selector_conflict':
      return localize(language, 'thread_state_id 不属于指定的线程或区间，需要去掉它或改用它所属的线程',
        'The thread_state_id does not belong to the requested thread or window; drop it or use its own thread');
    case 'no_thread_state_in_window': {
      const candidate = asRecord(Array.isArray(body.candidates) ? body.candidates[0] : undefined);
      const name = [readString(candidate.processName), readString(candidate.threadName)].filter(Boolean).join(' / ');
      return shorten(name
        ? localize(language, `该线程在区间内没有调度数据，需要换一个有数据的线程，如 ${name}`,
          `That thread has no scheduling data in the window; a thread with data is needed, such as ${name}`)
        : localize(language, '该线程在区间内没有调度数据，需要换一个有数据的线程',
          'That thread has no scheduling data in the window; a thread with data is needed'));
    }
    case 'invalid_thread_state_id':
    case 'thread_state_not_found':
      return localize(language, 'thread_state_id 无效或不存在，需要换一个存在的行或改用线程和区间',
        'The thread_state_id is invalid or missing; use an existing row, or a thread and a window');
    case 'invalid_integer':
      return localize(language, 'id 或时间戳不是整数，需要改成整数', 'An id or timestamp is not an integer');
    case 'invalid_name':
      return localize(language, '线程或进程名含控制字符或过长，需要改名', 'A thread or process name has control characters or is too long');
    default:
      return undefined;
  }
}

function narrateToolFailure(
  toolName: string,
  body: Record<string, unknown>,
  language: OutputLanguage,
): string {
  const rawDetail = readErrorText(body);
  // The default CLI now shows failed outcomes. Native SQL errors may echo
  // literals or source snippets; use the same bounded diagnosis as the log.
  // Typed policy actions and machine codes keep their existing repair text.
  const sqlDiagnostic = (toolName === 'execute_sql' || toolName === 'execute_sql_on') && rawDetail &&
    !readString(body.action_required) && !/^[a-z][a-z0-9_]*$/.test(rawDetail);
  const detail = sqlDiagnostic ? diagnosticLogIdentity(rawDetail, {domain: 'trace_processor', classifier: 'sql'}) : rawDetail;
  return shorten(detail
    ? localize(language, `${toolName} 失败：${detail}`, `${toolName} failed: ${detail}`)
    : localize(language, `${toolName} 失败`, `${toolName} failed`));
}

/**
 * True when a tool result reports failure.
 *
 * Read this from the **raw** result, before `projectToolResultForExternalSurface`
 * runs: a sensitive tool's projection is replaced wholesale by a rejection
 * envelope that carries no `success` field, so a failed source lookup would
 * otherwise be reported as an ordinary success and vanish from the timeline.
 * The failure flag is a boolean, not content, so carrying it across the
 * projection boundary discloses nothing.
 */
export function toolResultIsFailure(input: ToolResultNarrationInput): boolean {
  if (input.isError === true) return true;
  return readRuntimeToolResultFacts(input.result).success === false;
}

/**
 * True when a result is the system refusing the call, not the tool breaking.
 *
 * Around thirty MCP handlers answer a disallowed call with
 * `{success: false, action_required: '<what to do instead>'}` — an exhausted
 * per-phase tool budget, a plan phase closed without its expected evidence, an
 * artifact read that must fetch a summary first. Those are governance
 * decisions. `action_required` is the distinguishing field: a tool that
 * genuinely failed has no instruction to offer.
 *
 * The distinction matters because failure-rate monitoring treats them as
 * malfunctions. In a real run, one budget refusal plus two plan-phase
 * refusals were enough to trip the 60%-of-5 circuit breaker, whose remedy is
 * to tell the model to simplify its scope — the system manufacturing evidence
 * that the model is failing, then shrinking its room because of it.
 */
export {isPolicyRefusalResult};

/**
 * Tools whose whole job is to come back with hits.
 *
 * For these, how many hits is bookkeeping but *no* hits is an outcome: it is
 * the result that forces the model to look somewhere else. Enumerating the
 * tools rather than sniffing the body keeps a skill or SQL result that happens
 * to carry an empty array from being announced as a failed lookup. A coverage
 * test keeps this set in step with the registry.
 */
const RETRIEVAL_TOOLS: ReadonlySet<string> = new Set([
  'lookup_sql_schema',
  'lookup_knowledge',
  // Standalone public MCP server only (bin/smartperfetto-mcp.ts).
  'lookup_blog_knowledge',
  'lookup_strategy_detail',
  'lookup_app_source',
  'lookup_aosp_source',
  'lookup_kernel_source',
  'lookup_oem_sdk',
  'lookup_baseline',
  'query_perfetto_source',
  'query_code_graph',
  'search_codebase',
  'locate_trace_anchor',
  'find_codebase_files',
  'inspect_code_symbol',
  'resolve_symbol',
  'recall_similar_case',
  'recall_similar_result',
  'recall_patterns',
  'recall_project_memory',
  'list_stdlib_modules',
  'list_codebases',
  'search_knowledge',
]);

/**
 * Hits across the field names these tools actually use. `query_code_graph`
 * answers with `references`, the source lookups with `results`, others with
 * `chunks` or `matches`; missing every one of them means we cannot tell, which
 * is not the same as zero.
 */
function retrievalHitCount(body: Record<string, unknown>): number | undefined {
  const counts = ['results', 'references', 'chunks', 'matches', 'entries', 'hits', 'items', 'skills', 'cases', 'candidates', 'files', 'fileRefs']
    .map((field) => readCount(body[field]))
    .filter((count): count is number => count !== undefined);
  return counts.length === 0 ? undefined : Math.max(...counts);
}

export function formatToolResultNarration(input: ToolResultNarrationInput): string {
  const language = input.language ?? DEFAULT_OUTPUT_LANGUAGE;
  const toolName = shortToolName(readString(input.toolName) || 'unknown');
  const args = asRecord(input.args);
  const ownerNarrator = OWNER_NARRATORS.get(toolName);
  if (!input.privateContext && input.ownerResult !== undefined && ownerNarrator) {
    const ownerBody = readToolResultBody(input.ownerResult);
    // The authoritative failure (an error result or a failed receipt) wins over
    // whatever the body says; a refusal body still narrates its own stop.
    const failed = input.isError === true || readRuntimeToolResultFacts(input.ownerResult).success === false ||
      readRuntimeToolResultFacts(input.result).success === false;
    const owner = failed && ownerBody.success !== false ? undefined : ownerNarrator(toolName, ownerBody, language);
    if (owner !== undefined) return shorten(owner);
  }
  const body = readToolResultBody(input.result);

  if (toolName === 'read_session_history' && !toolResultIsFailure(input)) {
    if (body.kind === 'turn' && body.partial === true) {
      return localize(language, '这轮历史结果尚未完整完成，已保留其限制供继续核查',
        'This earlier result was incomplete; its limitations remain available for follow-up');
    }
    if (body.kind === 'index' && Array.isArray(body.entries) && body.entries.length === 0) {
      return localize(language, '本次会话没有可读取的已保存历史',
        'No saved history is available for this conversation');
    }
    return '';
  }

  if (input.privateContext) return privateToolOutcome(input, toolName, body, language);

  if (toolResultIsFailure(input)) {
    return (toolName === 'analyze_wait_chain' ? narrateWaitChainRefusal(body, language) : undefined)
      ?? narrateSourceAccessRefusal(input.result, language)
      ?? narrateToolFailure(toolName, body, language);
  }

  // Nothing parsed and no call context to fall back on.
  if (Object.keys(body).length === 0 && Object.keys(args).length === 0) return '';

  switch (toolName) {
    case 'execute_sql':
    case 'execute_sql_on': {
      if (toolName === 'execute_sql_on' && body.trace === 'both') {
        const groups = asRecord(body.comparison);
        const matched = readCount(asRecord(groups.matched).count);
        const baseline = readCount(asRecord(groups.currentOnly).count);
        const comparison = readCount(asRecord(groups.referenceOnly).count);
        if (matched === undefined || baseline === undefined || comparison === undefined) return '';
        return localize(language,
          `两侧匹配 ${matched} 组，基线另有 ${baseline} 组、对比侧另有 ${comparison} 组待核对`,
          `Matched ${matched} groups. Unmatched results include ${baseline} baseline and ${comparison} comparison groups.`);
      }
      // The dispatch line already said what the query is for. A row count does
      // not tell the reader whether it worked out — an empty result does, and
      // it is the case that forces the model to change approach.
      const rows = readCount(body.totalRows) ?? readCount(body.rowCount) ?? readCount(body.rows);
      return rows === 0
        ? localize(language, 'SQL 未查到匹配数据', 'SQL matched no rows')
        : '';
    }
    case 'fetch_artifact': {
      const rows = readCount(body.rows) ?? readCount(body.totalRows);
      return rows === 0
        ? localize(language, '该 artifact 没有数据行', 'That artifact has no rows')
        : '';
    }
    case 'detect_architecture': {
      const type = readString(body.type);
      if (!type) return '';
      if (type === 'UNKNOWN') return localize(language,
        '目标应用的出图证据不足，管线未定', 'Insufficient output evidence to identify the target app’s pipeline');
      const confidence = typeof body.confidence === 'number' && Number.isFinite(body.confidence)
        ? body.confidence
        : undefined;
      const observedShare = asRecord(body.additionalInfo).confidenceMeaning === 'observed_output_share';
      const confidenceText = confidence === undefined ? ''
        : observedShare
          ? localize(language, `（观测出图占比 ${Math.round(confidence * 100)}%）`, ` (${Math.round(confidence * 100)}% of observed output)`)
          : localize(language, `（置信度 ${confidence.toFixed(2)}）`, ` (confidence ${confidence.toFixed(2)})`);
      return shorten(localize(
        language,
        `识别为 ${type} 渲染架构${confidenceText}`,
        `Detected ${type} rendering architecture${confidenceText}`,
      ));
    }
    case 'analyze_wait_chain': {
      // The dispatch line already named the thread and the window. Only the
      // outcomes that change what the model does next speak: there is no chain
      // to follow, the thread never waited, the wait was idle, or the chain
      // ends in another thread waiting for an external event. A window with no
      // scheduling data never gets here: the handler answers it as a refusal.
      if (body.available === false) {
        switch (readString(body.unavailableReason)) {
          case 'task_state_running':
            return localize(language, '该线程在这段区间一直在运行，没有等待链可追',
              'The thread ran throughout that window; there is no wait chain to follow');
          case 'no_waiting_time':
            return localize(language, '所选区间内没有等待时间，没有等待链可追',
              'The selected window has no waiting time; there is no wait chain to follow');
          case 'wait_open_at_trace_end':
            return localize(language, '这段等待到 trace 结束都没有结束，没有唤醒者可追',
              'The wait never ended before the trace did; there is no waker to follow');
          default:
            return localize(language, '这段区间取不到等待链，trace 可能缺少 sched_waking',
              'No wait chain was available for that window; the trace may lack sched_waking');
        }
      }
      const anomalyIds = new Set((Array.isArray(body.anomalies) ? body.anomalies : [])
        .map((anomaly) => readString(asRecord(anomaly).id)));
      if (anomalyIds.has('idle_wait')) {
        return localize(language, '这段等待位于两个 slice 之间，更像线程空闲而不是卡顿耗时',
          'The wait sits between slices; it reads as idle time rather than slowness');
      }
      if (anomalyIds.has('peer_event_wait')) {
        const leaf = asRecord(body.longestEventWait);
        const thread = [readString(leaf.processName), readString(leaf.threadName)].filter(Boolean).join(' / ');
        const waitClass = readString(leaf.wakeSourceClass);
        const wake = waitClass ? waitClassText(waitClass, language) : '';
        return shorten(thread
          ? localize(language, `等待链终止于 ${thread} 等待外部事件${wake ? `（${wake}）` : ''}，这是要追的阻塞点`,
            `The chain ends in ${thread} waiting for an external event${wake ? ` (${wake})` : ''}; that is the blocker to follow`)
          : localize(language, '等待链终止于其他线程等待外部事件，这是要追的阻塞点',
            'The chain ends in another thread waiting for an external event; that is the blocker to follow'));
      }
      // Both, so a result that carried no state breakdown at all stays silent
      // rather than claiming the thread never waited.
      return readCount(body.waitingMs) === 0 && readCount(body.topWaits) === 0
        ? localize(language, '该线程在这段区间没有睡眠或不可中断等待',
          'The thread had no sleeping or uninterruptible wait in that window')
        : '';
    }
    case 'resolve_hypothesis': {
      // The verdict is the outcome; the dispatch only proposed it.
      const id = readString(body.hypothesisId) || readString(args.hypothesisId);
      const status = readString(body.status) || readString(args.status);
      if (!status) return '';
      const unresolved = readCount(body.unresolvedCount);
      const unresolvedText = unresolved !== undefined
        ? localize(language, `，剩余待验证 ${unresolved} 条`, `, ${unresolved} still unresolved`)
        : '';
      const idText = id ? ` ${id}` : '';
      return shorten(localize(
        language,
        `假设${idText} 收敛为 ${status}${unresolvedText}`,
        `Hypothesis${idText} resolved as ${status}${unresolvedText}`,
      ));
    }
    case 'update_plan_phase':
      // The dispatch names the phase and the target status. Only the plan
      // becoming complete is news.
      return body.allPhasesComplete === true
        ? localize(language, '全部计划阶段已完成', 'All plan phases complete')
        : '';
    case 'invoke_skill':
    case 'submit_plan':
    case 'revise_plan':
    case 'submit_hypothesis':
    case 'flag_uncertainty':
    case 'list_skills':
    case 'write_analysis_note':
      // These restate their own dispatch line. The skill engine reports its own
      // completion, and the `data` event lists the evidence that arrived.
      return '';
    default:
      if (RETRIEVAL_TOOLS.has(toolName)) {
        // An incomplete search (a budget stop, a match withheld outside the
        // provider grant) cannot say nothing matched.
        if (body.coverageComplete === false) {
          return localize(language, '检索未完整覆盖，结果可能不全', 'The search did not cover everything; results may be partial');
        }
        return retrievalHitCount(body) === 0
          ? localize(language, '未查到相关资料', 'No matching reference material')
          : '';
      }
      // No outcome we can state honestly. The caller drops the step rather
      // than printing a line that only repeats the call above it.
      return '';
  }
}
