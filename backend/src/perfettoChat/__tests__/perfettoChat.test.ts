// SPDX-License-Identifier: AGPL-3.0-or-later

import {execFile, execFileSync} from 'node:child_process';
import {mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {describe, expect, it, jest} from '@jest/globals';
import * as chatConfig from '../config';
import * as piSession from '../piSession';
import {beginChatTurn, closeChatSession, executeChatTurn, findChatSession, openChatSession, stopChatTurn} from '../sessions';
import {describeSkillCatalog, discoverPerfetto, parameterArgs, readSkillResource, type Bundle} from '../skillBundle';
import {EvidencePages, TOOL_RESULT_LIMIT} from '../evidencePages';
import * as runner from '../runner';
import {makeChatTools, type TraceReference} from '../tools';
import {chatProfileRevision} from '../config';
import {parseSelection, prepareTraceInput, resolveChatTrace, selectionWithinBounds} from '../trace';
import {observedTraceInterval} from '../traceReference';
import {buildTraceOwnerMetadata, writeTraceMetadata} from '../../services/traceMetadataStore';
import type {RequestContext} from '../../middleware/auth';

const context: RequestContext = {
  authType: 'dev', userId: 'local', workspaceId: 'workspace-a', tenantId: 'tenant-a',
  scopes: ['trace:read'], roles: [], requestId: 'test',
};
const profile = {endpoint: new URL('http://127.0.0.1:3210/v1'), model: 'fixture', apiKey: 'fixture'};

describe('Perfetto chat contracts', () => {
  it('binds the immutable session scope and fences repeat or competing turns', async () => {
    const id = await openChatSession(context, profile);
    const session = findChatSession(context, id)!;
    expect(findChatSession({...context, workspaceId: 'workspace-b'}, id)).toBeUndefined();
    expect(findChatSession({...context, userId: 'another-user'}, id)).toBeUndefined();
    const turn = beginChatTurn(session, 'turn-1', 'question', undefined);
    expect(() => beginChatTurn(session, 'turn-1', 'question', undefined)).toThrow('TURN_ALREADY_SUBMITTED');
    expect(() => beginChatTurn(session, 'turn-1', 'different question', undefined)).toThrow('TURN_ID_CONFLICT');
    expect(() => beginChatTurn(session, 'turn-2', 'question', undefined)).toThrow('TURN_ALREADY_ACTIVE');
    stopChatTurn(session, 'another-turn');
    expect(turn.controller.signal.aborted).toBe(false);
    closeChatSession(session);
    expect(turn.controller.signal.aborted).toBe(true);
    expect(findChatSession(context, id)).toBeUndefined();
    const events: string[] = [];
    await executeChatTurn(context, session, turn, profile, 'question', undefined, event => events.push(event.type));
    expect(events).toEqual(['turn_started', 'turn_cancelled']);
  });

  it.each([
    ['MODEL_REQUEST_LIMIT', 'MODEL_REQUEST_LIMIT'],
    ['MODEL_CONNECTION_FAILED', 'MODEL_CONNECTION_FAILED'],
    ['TOOL_BUDGET_EXCEEDED', 'TOOL_BUDGET_EXCEEDED'],
    ['private upstream detail', 'MODEL_RESPONSE_FAILED'],
  ])('projects %s into the public turn terminal', async (reason, publicCode) => {
    const id = await openChatSession(context, profile);
    const session = findChatSession(context, id)!;
    const configured = jest.spyOn(chatConfig, 'loadChatProfile').mockReturnValue(profile);
    const model = jest.spyOn(piSession, 'runPiTurn').mockRejectedValue(new Error(reason));
    try {
      const turn = beginChatTurn(session, 'limited', 'question', undefined);
      const events: object[] = [];
      await executeChatTurn(context, session, turn, profile, 'question', undefined, event => events.push(event));
      expect(events).toEqual([{type: 'turn_started'}, {type: 'turn_failed', code: publicCode}]);
    } finally {
      model.mockRestore();
      configured.mockRestore();
      closeChatSession(session);
    }
  });

  it('revises the opaque model profile across configuration changes', () => {
    expect(chatProfileRevision(profile)).toBe(chatProfileRevision({...profile}));
    expect(chatProfileRevision(profile)).not.toBe(chatProfileRevision({...profile, apiKey: 'different-key'}));
    expect(chatProfileRevision(profile)).not.toBe(chatProfileRevision({...profile, endpoint: new URL('http://127.0.0.1:3210/another-v1')}));
  });

  it('resolves relative store paths and holds the exact file beyond a rename', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'sp-chat-trace-test-'));
    const previous = process.env.SMARTPERFETTO_TRACE_UPLOAD_DIR;
    process.env.SMARTPERFETTO_TRACE_UPLOAD_DIR = path.relative(process.cwd(), dir);
    try {
      const id = 'asset-a';
      const filepath = path.join(dir, id + '.trace');
      await writeFile(filepath, 'original');
      await writeTraceMetadata({id, filename: 'same-name.trace', size: 8, status: 'ready',
        uploadedAt: new Date().toISOString(), path: path.relative(process.cwd(), filepath),
        ...buildTraceOwnerMetadata(context)});
      await expect(resolveChatTrace(id, {...context, workspaceId: 'other-workspace'}))
        .rejects.toThrow('TRACE_UNAVAILABLE');
      const asset = await resolveChatTrace(id, context);
      expect(path.isAbsolute(asset.path)).toBe(true);
      const pinned = await prepareTraceInput(asset);
      try {
        await rename(filepath, filepath + '.old');
        await writeFile(filepath, 'different');
        expect((await resolveChatTrace(id, context)).identity).not.toBe(asset.identity);
        expect(await readFile(pinned.file, 'utf8')).toBe('original');
        await expect(prepareTraceInput(asset)).rejects.toThrow('TRACE_UNAVAILABLE');
      } finally {
        await pinned.dispose();
      }
    } finally {
      if (previous === undefined) delete process.env.SMARTPERFETTO_TRACE_UPLOAD_DIR;
      else process.env.SMARTPERFETTO_TRACE_UPLOAD_DIR = previous;
      await rm(dir, {recursive: true, force: true});
    }
  });

  it('validates time ranges with signed decimal precision and binds the Trace', () => {
    const input = {kind: 'area', traceId: 'trace-a', startNs: '9007199254740993', endNs: '9007199254740995'};
    const selection = parseSelection(input, 'trace-a')!;
    expect(selection).toEqual(input);
    expect(selectionWithinBounds(selection, {start_ns: '9007199254740992', end_ns: '9007199254740994'})).toBe(false);
    expect(selectionWithinBounds(selection, {start_ns: '9007199254740992', end_ns: '9007199254740995'})).toBe(true);
    expect(() => parseSelection(input, 'trace-b')).toThrow('INVALID_SELECTION');
    expect(() => parseSelection({...input, startNs: 42}, 'trace-a')).toThrow('INVALID_SELECTION');
    expect(() => parseSelection({...input, startNs: '00042'}, 'trace-a')).toThrow('INVALID_SELECTION');
    expect(() => parseSelection({...input, endNs: '9223372036854775808'}, 'trace-a')).toThrow('INVALID_SELECTION');
  });

  it('discovers indexed guides without enabling trace access or counting prose as native evidence', async () => {
    const path = 'references/evidence/sql-guardrails.md';
    const workflow = 'references/workflows/frameworks-games.md';
    const files = new Map([
      [path, Buffer.from('SPAN_JOIN input check')],
      [workflow, Buffer.from('Compose phases')],
      ['references/workflow-index.json', Buffer.from(JSON.stringify({
        workflows: [{id: 'frameworks-games', reference: workflow, topics: 'Compose 重组'}],
        guides: [
          {id: 'perfetto-sql', reference: path, topics: 'SPAN_JOIN 调试'},
          {id: 'missing', reference: 'references/evidence/missing.md'},
          {id: 'invalid', reference: 'scripts/other.md'},
        ],
      }))],
      ['scripts/other.md', Buffer.from('not a resource')],
    ]);
    const bundle = {name: 'fixture', description: 'fixture', files};
    const signal = new AbortController().signal;
    const onResults = jest.fn();
    const tools = makeChatTools({
      bundle, signal, authorize: async () => {}, onBudgetExceeded: jest.fn(),
      onTool: jest.fn(), onResults, onReference: jest.fn(),
    });
    expect(tools.map(t => t.name)).toEqual(['discover_perfetto', 'read_perfetto_resource']);
    const [discover, read] = tools;
    const context = {} as Parameters<typeof discover.execute>[4];
    const result = await discover.execute('lookup', {search: 'SPAN_JOIN 调试'}, signal, undefined, context);
    expect(result.details).toEqual({});
    const part = result.content[0];
    if (part.type !== 'text') throw new Error('expected guide catalog');
    const catalog = JSON.parse(part.text);
    expect(catalog).toEqual({queries: [], skills: [], guides: [{id: 'perfetto-sql', path}]});
    const doc = await read.execute('guide', {path: catalog.guides[0].path}, signal, undefined, context);
    expect(doc.details).toEqual({skillDocument: true});
    expect(doc.content[0]).toMatchObject({text: expect.stringContaining('SPAN_JOIN input check')});
    expect(onResults).not.toHaveBeenCalled();
    expect(discoverPerfetto(bundle, '重组', 0).guides).toEqual([{id: 'frameworks-games', path: workflow}]);
    expect(discoverPerfetto(bundle, '', 0).guides).toHaveLength(2);
    expect(discoverPerfetto(bundle, '', 1).guides).toEqual([{id: 'perfetto-sql', path}]);
  });

  it('finds a standalone query by a recorded signal in its SQL without returning SQL or dependent steps', () => {
    const root = 'references/generated/runtime/';
    const path = 'sql/example/measurement.sql';
    const files = new Map([
      [root + 'skill-index.json', Buffer.from(JSON.stringify({skills: {example: 'skills/example.json'}}))],
      [root + 'skills/example.json', Buffer.from(JSON.stringify({runtime_status: 'executable'}))],
      [root + 'queries/example.json', Buffer.from(JSON.stringify({queries: [
        {id: 'example/time', path}, {id: 'example/dependent', path, template: {result_dependencies: ['input']}},
      ]}))],
      ['references/generated/' + path, Buffer.from("SELECT name FROM slice WHERE name IN ('Compose:recompose', 'mem.rss')")],
    ]);
    const bundle = {name: 'fixture', description: 'fixture', files};
    for (const signal of ['compose:RECOMPOSE', 'mem.rss']) {
      const result = discoverPerfetto(bundle, signal, 0);
      expect(result.queries.map(q => q.id)).toEqual(['example/time']);
      expect(JSON.stringify(result)).not.toContain('SELECT');
    }
    expect(discoverPerfetto(bundle, 'mem.rs', 0).queries).toEqual([]);
  });

  it('discovers exact query IDs and sends only declared scalar parameters', () => {
    const root = 'references/generated/runtime/';
    const files = new Map<string, Buffer>();
    files.set('SKILL.md', Buffer.from('fixture skill'));
    const sqlResource = 'references/generated/sql/startup/measurement.sql';
    files.set(sqlResource, Buffer.from('SELECT time_to_initial_display AS ttid'));
    files.set(root + 'skill-index.json', Buffer.from(JSON.stringify({skills: {startup: 'skills/startup.json'}})));
    files.set(root + 'skills/startup.json', Buffer.from(JSON.stringify({runtime_status: 'executable', workflow: 'launch',
      steps: [{query_id: 'startup/overview', name: '启动统计'}], inputs: [
      {name: 'start_ts', type: 'timestamp', required: true},
      {name: 'package', type: 'string', required: false},
    ]})));
    files.set(root + 'queries/startup.json', Buffer.from(JSON.stringify({queries: [
      {id: 'startup/overview', path: 'sql/startup/measurement.sql', template: {parameters: ['start_ts', 'package']}},
      {id: 'startup/dependent', template: {result_dependencies: ['overview']}},
      {id: 'startup/matrix', template: {result_dependencies: [], result_references: ['overview']}},
    ]})));
    const bundle: Bundle = {name: 'fixture', description: 'fixture', files};
    expect(describeSkillCatalog(bundle, undefined, 'start')).toEqual({skills: ['startup']});
    expect(describeSkillCatalog(bundle, 'startup')).toMatchObject({queries: [
      {id: 'startup/overview', standalone: true, parameters: ['start_ts', 'package'], nullableParameters: ['package']},
      {id: 'startup/dependent', standalone: false},
      {id: 'startup/matrix', standalone: false},
    ]});
    expect(discoverPerfetto(bundle, '启动', 0)).toMatchObject({queries: [
      {id: 'startup/overview', parameters: ['start_ts', 'package'], nullableParameters: ['package']},
    ]});
    expect(discoverPerfetto(bundle, 'Launch', 0)).toMatchObject({skills: [{id: 'startup', requiredInputs: ['start_ts']}],
      queries: [{id: 'startup/overview'}]});
    const discovered = discoverPerfetto(bundle, '启动', 0).queries[0];
    expect(discovered.sqlResource).toBe(sqlResource);
    expect(readSkillResource(bundle, discovered.sqlResource!, 0)).toMatchObject({text: 'SELECT time_to_initial_display AS ttid'});
    const missing = {...bundle, files: new Map(files)};
    missing.files.delete(sqlResource);
    expect(discoverPerfetto(missing, '启动', 0).queries[0].sqlResource).toBeUndefined();
    for (const id of ['startup/dependent', 'startup/matrix']) {
      expect(() => parameterArgs(bundle, 'query', id, {})).toThrow('QUERY_REQUIRES_WORKFLOW');
    }
    expect(parameterArgs(bundle, 'query', 'startup/overview', {start_ts: '9007199254740993', package: null}))
      .toEqual(['--param', 'start_ts=9007199254740993', '--param', 'package=null']);
    expect(parameterArgs(bundle, 'skill', 'startup', {start_ts: '9007199254740993'}))
      .toEqual(['--param', 'start_ts=9007199254740993']);
    expect(() => parameterArgs(bundle, 'query', 'startup/overview', {start_ts: null}))
      .toThrow('INVALID_SKILL_PARAMETER');
    expect(() => parameterArgs(bundle, 'skill', 'startup', {package: null}))
      .toThrow('INVALID_SKILL_PARAMETER');
    expect(() => parameterArgs(bundle, 'query', 'startup/overview', {sql: 'DROP TABLE slice'}))
      .toThrow('INVALID_SKILL_PARAMETER');
    expect(() => readSkillResource(bundle, '../SKILL.md', 0)).toThrow('RESOURCE_UNAVAILABLE');
    expect(() => readSkillResource(bundle, '/SKILL.md', 0)).toThrow('RESOURCE_UNAVAILABLE');
  });

  it('preserves bounded, pageable native evidence and keeps each handle confined to its turn', () => {
    const pages = new EvidencePages();
    const wideRow = Object.fromEntries(Array.from({length: 40}, (_, i) => [`field_${i}`, 'x'.repeat(1000)]));
    const narrowRow = {value: 7};
    const result = {skillId: 'workflow', status: 'completed', truncated: true, evidence: [
      {queryId: 'workflow/dependent', status: 'observed', rows: [wideRow, narrowRow], rowCount: 5, truncated: true},
      {queryId: 'workflow/next', status: 'observed', rows: [narrowRow], rowCount: 1},
    ]};
    const summary = pages.project(result);
    if (!('resultId' in summary)) throw new Error('expected retained projection');
    expect(JSON.stringify(summary).length).toBeLessThanOrEqual(TOOL_RESULT_LIMIT);
    expect(summary).toMatchObject({skillId: 'workflow', truncated: true, evidence: [
      {queryId: 'workflow/dependent', rowCount: 5, retainedRows: 2, sourceTruncated: true, rows: []},
      {queryId: 'workflow/next', rows: [narrowRow]},
    ]});
    const recovered: Record<string, unknown>[] = [];
    let rowOffset = 0;
    let columnOffset = 0;
    do {
      const page = pages.read(summary.resultId, 0, rowOffset, columnOffset);
      expect(JSON.stringify(page).length).toBeLessThanOrEqual(TOOL_RESULT_LIMIT);
      page.rows.forEach((row, i) => { recovered[rowOffset + i] = {...recovered[rowOffset + i], ...row}; });
      if (page.nextRowOffset === undefined) break;
      expect(page.nextRowOffset > rowOffset || page.nextColumnOffset! > columnOffset).toBe(true);
      rowOffset = page.nextRowOffset;
      columnOffset = page.nextColumnOffset!;
    } while (true);
    expect(recovered).toEqual([wideRow, narrowRow]);
    expect(() => new EvidencePages().read(summary.resultId, 0, 0, 0)).toThrow('RESULT_UNAVAILABLE');
    expect(() => pages.read(summary.resultId, 0, 0, 99)).toThrow('INVALID_RESULT_OFFSET');
  });

  it('gives the model the same validated native intervals as the Viewer, including in paged Skills', async () => {
    const interval = {startNs: '40919843208025', endNs: '40920145047462'};
    const queryId = 'example/startup';
    const row = {ts: interval.startNs, dur: '301839437'};
    const invalid = [{...row, end_ts: '100'}, {...row, ts: '0'}];
    const bundle: Bundle = {name: 'fixture', description: 'fixture', files: new Map()};
    const references: TraceReference[] = [];
    const onResults = jest.fn();
    const authorize = jest.fn(async () => {});
    const native = jest.spyOn(runner, 'runStandardSkill');
    const signal = new AbortController().signal;
    const tools = makeChatTools({
      bundle, signal, authorize, onBudgetExceeded: () => {}, onTool: () => {},
      onResults, onReference: reference => references.push(reference),
      getTrace: async () => ({
        id: 'private-trace-id', file: '/private/trace', probe: {bounds: {start_ns: '40918196364721', end_ns: interval.endNs}},
        runtime: {bundle, root: '', python: '', processor: '', processorDigest: ''},
      }),
    });
    async function invoke(name: string, args: object) {
      const tool = tools.find(item => item.name === name)!;
      const response = await tool.execute('private-call-id', args, signal, undefined, {} as Parameters<typeof tool.execute>[4]);
      const part = response.content[0];
      if (part.type !== 'text') throw new Error('expected tool text');
      expect(part.text).not.toMatch(/private-trace-id|private-call-id|\/private\/trace/);
      expect(part.text.length).toBeLessThanOrEqual(TOOL_RESULT_LIMIT);
      return JSON.parse(part.text);
    }
    const observed = {queryId, status: 'observed', rows: [row, ...invalid], rowCount: 3};
    try {
      native.mockResolvedValueOnce(observed);
      const query = await invoke('query_trace', {id: queryId});
      expect(onResults).toHaveBeenLastCalledWith('private-trace-id', [{queryId, rowCount: 3}]);
      expect(query.timelineIntervals).toEqual([{rowIndex: 0, ...interval,
        startSecondsFromTraceStart: '1.646843304', endSecondsFromTraceStart: '1.948682741'}]);
      expect(references).toEqual([{referenceId: expect.any(String), traceId: 'private-trace-id',
        toolCallId: 'private-call-id', label: queryId, ...interval}]);

      const large = Array.from({length: 28}, () => ({text: 'x'.repeat(1000)}));
      native.mockResolvedValueOnce({skillId: 'example', status: 'completed', evidence: [
        {queryId: 'example/empty', status: 'empty', rowCount: 0, rows: []},
        {queryId, status: 'observed', rows: [row, ...invalid, ...large], rowCount: 31},
      ]});
      const skill = await invoke('run_perfetto_skill', {id: 'example'});
      expect(skill.evidence[1]).toMatchObject({queryId, timelineIntervals: query.timelineIntervals});
      const page = await invoke('read_perfetto_result', {resultId: skill.resultId, evidenceIndex: 1});
      expect(page).toMatchObject({queryId, timelineIntervals: query.timelineIntervals});
      expect(onResults.mock.calls).toHaveLength(2); // Reading a page doesn't execute a query.
      expect(onResults).toHaveBeenLastCalledWith('private-trace-id', [
        {queryId: 'example/empty', rowCount: 0}, {queryId, rowCount: 31},
      ]);
      expect(references).toHaveLength(2);
      expect(references[1]).toMatchObject({label: queryId, ...interval});
      // Non-locatable rows can precede valid intervals in a native result.
      native.mockResolvedValueOnce({queryId, status: 'observed', rows: [
        ...invalid, {dur: '0'}, row, row, row,
        {start_ts: '40918196364722', end_ts: '40918196364725'}, ...invalid, ...large,
      ]});
      const later = await invoke('query_trace', {id: queryId});
      const retained = later.evidence[0];
      expect(retained.timelineIntervals.map((ref: {rowIndex: number}) => ref.rowIndex)).toEqual([3, 4, 5]);
      const unlinked = await invoke('read_perfetto_result', {resultId: later.resultId, evidenceIndex: 0, rowOffset: 6});
      expect(unlinked.rows[0]).toEqual({
        start_ts: '40918196364722', end_ts: '40918196364725',
        traceRelativeTime: {startSecondsFromTraceStart: '0.000000001', endSecondsFromTraceStart: '0.000000004'},
      });
      expect(retained.rows[6]).toEqual(unlinked.rows[0]);
      expect(unlinked.rows.slice(1, 3)).toEqual(invalid);
      expect(unlinked.timelineIntervals).toEqual([]);
      expect(references).toHaveLength(5);
      const queryTool = tools.find(tool => tool.name === 'query_trace')!;
      const metadata = async (result: unknown) => {
        native.mockResolvedValueOnce(result);
        return (await queryTool.execute('call', {id: queryId}, signal, undefined,
          {} as Parameters<typeof queryTool.execute>[4])).details;
      };
      const empty = {queryId, status: 'empty', rows: [], rowCount: 0};
      expect(await metadata(empty)).toEqual({nativeQueryEvidence: true});
      expect(onResults).toHaveBeenCalledTimes(3);
      for (const invalid of [
        {rowCount: undefined}, {rowCount: null}, {rowCount: -1}, {rowCount: 0.5},
        {rowCount: Number.MAX_SAFE_INTEGER + 1}, {rowCount: 1}, {status: 'unavailable'},
        {status: 'observed'}, {rows: [row]}, {queryId: '/private/trace'}, {queryId: 'a/' + 'x'.repeat(160)},
      ]) expect(await metadata({...empty, ...invalid})).toEqual({});
      expect(onResults).toHaveBeenCalledTimes(3);
      native.mockImplementationOnce(async () => {
        authorize.mockRejectedValueOnce(new Error('TRACE_UNAVAILABLE'));
        return observed;
      });
      expect(await invoke('query_trace', {id: queryId})).toEqual({error: 'TRACE_UNAVAILABLE'});
      expect(onResults).toHaveBeenCalledTimes(3);
      expect(references).toHaveLength(5);
    } finally {
      native.mockRestore();
    }
  });

  it('drives the real Pi SDK through fetch and fences each outbound request', async () => {
    const {stdout} = await promisify(execFile)(process.execPath, [
      '--import', 'tsx', 'src/perfettoChat/__tests__/piTransportFixture.ts',
    ], {timeout: 15_000});
    expect(stdout.trim()).toBe('transport-ok');
  }, 20_000);
});

function resolvePython(): string | undefined {
  if (process.platform === 'win32') return undefined;
  try {
    return execFileSync('python3', [
      '-I', '-c', 'import sys; assert sys.version_info >= (3, 11); print(sys.executable)',
    ], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000}).trim();
  } catch {
    return undefined;
  }
}

const python = resolvePython();
const processGroupTest = python ? it : it.skip;
processGroupTest('retains late workflow measurements when nested steps exhaust the projection', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'perfetto-chat-evidence-'));
  const scriptDir = path.join(dir, 'scripts');
  const input = path.join(dir, 'input.trace');
  const previousEstimate = process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES;
  process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES = '1';
  try {
    await mkdir(scriptDir);
    await writeFile(input, 'fixture');
    await writeFile(path.join(scriptDir, 'perfetto_skill.py'), [
      'import json, sys',
      'from pathlib import Path',
      'items = [dict(skill_id="nested", query_id=f"nested/{i}", rows=[]) for i in range(25)]',
      'items[21] = dict(skill_id="workflow", query_id="workflow/summary", status="observed", rows=[{"value": 42}])',
      'out = Path(sys.argv[sys.argv.index("--output-dir") + 1]) / "result.json"',
      'out.write_text(json.dumps(dict(skill_id="workflow", status="completed", evidence=items)))',
    ].join('\n'));
    const bundle: Bundle = {name: 'fixture', description: '', files: new Map([
      ['references/generated/runtime/skills/workflow.json', Buffer.from('{"inputs":[]}')],
    ])};
    const result = await runner.runStandardSkill({bundle, root: dir, python: python!, processor: '', processorDigest: ''},
      input, 'skill', 'workflow', {}, new AbortController().signal) as {evidence: {queryId: string}[]; truncated: boolean};
    expect(result.truncated).toBe(true);
    expect(result.evidence).toHaveLength(15);
    expect(result.evidence.slice(-2)).toMatchObject([
      {queryId: 'workflow/summary', status: 'observed', rows: [{value: 42}]}, {queryId: 'nested/24'},
    ]);
  } finally {
    if (previousEstimate === undefined) delete process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES;
    else process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES = previousEstimate;
    await rm(dir, {recursive: true, force: true});
  }
});

processGroupTest('cancels the Python supervisor and its separate native process group (POSIX, Python 3.11+)', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'perfetto-chat-cancel-'));
  const scripts = path.join(dir, 'scripts');
  const marks = path.join(dir, 'pids');
  const input = path.join(dir, 'input.trace');
  const abort = new AbortController();
  const prevEstimate = process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES;
  process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES = '1';
  let result: Promise<unknown> | undefined;
  try {
    await mkdir(scripts);
    await writeFile(input, 'fixture');
    // Emulate the pinned runner's detached guardian and its native child.
    await writeFile(path.join(scripts, 'perfetto_probe.py'), `
import os, subprocess, sys, time
source = "import os, subprocess, sys; child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)']); from pathlib import Path; marker = Path(sys.argv[1]); staging = marker.with_suffix('.tmp'); staging.write_text(str(os.getpid()) + ':' + str(child.pid)); staging.replace(marker); child.wait()"
subprocess.Popen([sys.executable, '-c', source, ${JSON.stringify(marks)}], start_new_session=True)
time.sleep(60)
`);
    const stopping = runner.runStandardSkill({
      root: dir, python: python!, processor: '/unused', processorDigest: '',
      bundle: {name: 'fixture', description: '', files: new Map()},
    }, input, 'probe', '', {}, abort.signal);
    result = stopping.then(() => 'unexpected-success', error => error);
    let pids: number[] | undefined;
    for (let i = 0; i < 150 && !pids; i++) {
      try { pids = (await readFile(marks, 'utf8')).split(':').map(Number); }
      catch { await new Promise(resolve => setTimeout(resolve, 20)); }
    }
    expect(pids).toHaveLength(2);
    abort.abort('test-cancel');
    expect(await result).toBe('test-cancel');
    for (const pid of pids!) {
      let exited = false;
      for (let i = 0; i < 150 && !exited; i++) {
        try { process.kill(pid, 0); }
        catch (error) { exited = (error as NodeJS.ErrnoException).code === 'ESRCH'; }
        if (!exited) {
          // A killed grandchild may remain a zombie briefly until PID 1 reaps it.
          const processState = await promisify(execFile)('ps', ['-o', 'stat=', '-p', String(pid)])
            .then(value => value.stdout.trim(), () => '');
          exited = processState === '' || processState.startsWith('Z');
        }
        if (!exited) await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(exited).toBe(true);
    }
    expect((await readdir(dir)).some(name => name.startsWith('run-'))).toBe(false);
  } finally {
    abort.abort('test-cleanup');
    await result;
    if (prevEstimate === undefined) delete process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES;
    else process.env.SMARTPERFETTO_TP_MIN_ESTIMATE_BYTES = prevEstimate;
    await rm(dir, {recursive: true, force: true});
  }
}, 10_000);

describe('observed trace references', () => {
  const start = '40919843208025';
  const end = '40920145047462';
  const duration = '301839437';
  const bounds = {start_ns: start, end_ns: end};

  it('locates the same native event from standalone-query and complete-Skill rows', () => {
    for (const row of [
      {ts: start, dur: duration},
      {ts: start, dur_ns: duration},
      {start_ts: start, end_ts: end},
      {start_ts: start, end_ts: end, dur_ns: duration},
      {ts: start, dur: duration, start_ts: start, end_ts: end, dur_ns: duration},
    ]) {
      expect(observedTraceInterval(row, bounds)).toEqual({startNs: start, endNs: end,
        startSecondsFromTraceStart: '0.000000000', endSecondsFromTraceStart: '0.301839437'});
    }
  });

  it('rejects conflicting endpoints, units, non-positive durations and out-of-trace rows', () => {
    for (const row of [
      {ts: start, dur: duration, start_ts: '40919843208026', end_ts: end},
      {start_ts: start, end_ts: end, dur_ns: '1'},
      {ts: start, dur: duration, dur_ns: '1'},
      {ts: start, dur_ms: 301.8},
      {start_ts: Number(start), end_ts: end},
      {start_ts: start, end_ts: 'invalid'},
      {ts: start, dur: '-1'}, {ts: start, dur: '0'},
      {start_ts: '40919843208024', end_ts: end},
      {start_ts: start, end_ts: '40920145047463'},
    ]) {
      expect(observedTraceInterval(row, bounds)).toBeUndefined();
    }
  });

  it('adds nanoseconds above JS safe integer precision and rejects signed int64 overflow', () => {
    const max = '9223372036854775807';
    const wideBounds = {start_ns: '-9223372036854775808', end_ns: max};
    expect(observedTraceInterval({ts: '9223372036854775806', dur: '1'}, wideBounds))
      .toEqual({startNs: '9223372036854775806', endNs: max,
        startSecondsFromTraceStart: '18446744073.709551614', endSecondsFromTraceStart: '18446744073.709551615'});
    expect(observedTraceInterval({ts: max, dur_ns: '1'}, wideBounds)).toBeUndefined();
  });
});
