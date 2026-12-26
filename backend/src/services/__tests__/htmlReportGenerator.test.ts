// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import { HTMLReportGenerator, type AgentDrivenReportData } from '../htmlReportGenerator';
import {createDataEnvelope, type DataEnvelope} from '../../types/dataContract';
import {QUERY_REVIEW_SCHEMA_VERSION, type QueryReviewV1} from '../../types/queryReviewContract';
import {routeAdaptiveEvidencePreflight} from '../../agentRuntime/adaptiveEvidenceRouter';
import type {ClaimSupportV1, EvidenceAnchorV1} from '../../types/evidenceContract';
import type {IdentityResolutionV1} from '../../types/identityContract';

const originalOutputLanguage = process.env.SMARTPERFETTO_OUTPUT_LANGUAGE;

function claimDetailReport(contract: unknown): AgentDrivenReportData {
  return {
    traceId: 'trace-details', query: 'Explain every finding', timestamp: 1714600000000,
    hypotheses: [], dialogue: [],
    result: {sessionId: 'session-details', success: false, findings: [], hypotheses: [],
      conclusion: 'Keep the original conclusion.', conclusionContract: contract,
      confidence: 0.5, rounds: 1, totalDurationMs: 100},
  };
}

function makeEnvelopeWithFrameId(frameId: number): DataEnvelope {
  return {
    meta: {
      type: 'skill_result',
      version: '2.0.0',
      source: 'scrolling_analysis:get_app_jank_frames#t1',
      timestamp: Date.now(),
      skillId: 'scrolling_analysis',
      stepId: 'get_app_jank_frames',
    },
    display: {
      layer: 'list',
      format: 'table',
      title: '掉帧列表',
      columns: [
        { name: 'frame_id', label: '帧 ID', type: 'number' as any },
        { name: 'dur_ms', label: '帧耗时', type: 'number' as any },
      ],
    },
    data: {
      columns: ['frame_id', 'dur_ms'],
      rows: [[frameId, 16.9]],
    } as any,
  };
}

function makeEnvelopeWithQueryReview(): DataEnvelope {
  const queryReview: QueryReviewV1 = {
    schemaVersion: QUERY_REVIEW_SCHEMA_VERSION,
    id: 'qr:execute_sql:report',
    producer: {kind: 'execute_sql', sourceToolCallId: 'execute_sql:report'},
    title: 'SQL review',
    purpose: 'Review SQL output',
    source: {evidenceRefId: 'data:sql:report', queryHash: 'hash-report'},
    reads: [{table: 'thread_state', confidence: 'observed'}],
    filters: [{expression: 'dur > 0', confidence: 'observed'}],
    outputShape: [{name: 'dur_ms', type: 'duration', required: true}],
    guardrails: [{ruleId: 'safe-duration-boundary', message: 'review duration handling', severity: 'warning'}],
    limitations: ['review-only metadata'],
    observedExecution: {executed: true, executableSql: 'SELECT dur FROM thread_state WHERE dur > 0', rowCount: 1},
    allowedUse: 'review_metadata_only',
  };
  return createDataEnvelope(
    {columns: ['dur_ms'], rows: [[10]]},
    {
      type: 'sql_result',
      source: 'execute_sql',
      title: 'SQL Query',
      evidenceRefId: 'data:sql:report',
      queryHash: 'hash-report',
      queryReview,
    },
  );
}

describe('HTMLReportGenerator', () => {
  beforeEach(() => {
    delete process.env.SMARTPERFETTO_OUTPUT_LANGUAGE;
  });

  afterAll(() => {
    if (originalOutputLanguage === undefined) {
      delete process.env.SMARTPERFETTO_OUTPUT_LANGUAGE;
    } else {
      process.env.SMARTPERFETTO_OUTPUT_LANGUAGE = originalOutputLanguage;
    }
  });

  test('does not render identifier columns with thousands separators', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-1',
      query: '分析滑动掉帧',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [makeEnvelopeWithFrameId(1435508)],
      result: {
        sessionId: 'session-1',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('1435508');
    expect(html).not.toContain('1,435,508');
  });

  test('adds one provenance line counting delivered run supplements, never their text', () => {
    const html = new HTMLReportGenerator().generateAgentDrivenHTML({
      result: {success: true, conclusion: 'x', findings: [], hypotheses: [], confidence: 0.5, rounds: 1, totalDurationMs: 1,
        runSupplements: [{id: 'a', sequence: 1, deliveredRequestIndex: 2, text: 'SECRET_SUPPLEMENT_TEXT'}]},
      hypotheses: [], dataEnvelopes: [], traceId: 't', query: 'q', timestamp: 1, outputLanguage: 'en',
    } as any);
    expect(html).toContain('1 user supplement(s) entered');
    expect(html).not.toContain('SECRET_SUPPLEMENT_TEXT');
    const none = new HTMLReportGenerator().generateAgentDrivenHTML({
      result: {success: true, conclusion: 'x', findings: [], hypotheses: [], confidence: 0.5, rounds: 1, totalDurationMs: 1},
      hypotheses: [], dataEnvelopes: [], traceId: 't', query: 'q', timestamp: 1, outputLanguage: 'en',
    } as any);
    expect(none).not.toContain('user supplement');
  });

  test('escapes nested report keys and object values', () => {
    const generator = new HTMLReportGenerator();
    const renderDeepAnalysisCard = (
      generator as unknown as {
        renderDeepAnalysisCard(item: unknown, index: number): string;
      }
    ).renderDeepAnalysisCard.bind(generator);
    const payload = '</span><img src=x onerror="fetch(\'/api/v1/providers\')">';

    const html = renderDeepAnalysisCard({
      title: 'safe',
      [`metric_${payload}`]: {nested: {payload}},
    }, 0);

    expect(html).not.toContain('<img');
    expect(html).not.toContain('</span><img');
    expect(html).toContain('&lt;/span&gt;&lt;img');
  });

  test('lists the internal knowledge a run delivered and grades its cited locations, never as evidence', () => {
    const base = `eks_${'a'.repeat(24)}`;
    const reportFor = (knowledgeUse?: unknown) => new HTMLReportGenerator().generateAgentDrivenHTML({
      traceId: 'trace-knowledge', query: 'Explain XRenderCompositorWorker', outputLanguage: 'en', timestamp: Date.now(),
      hypotheses: [], dialogue: [], dataEnvelopes: [],
      result: {sessionId: 'session-knowledge', success: true, findings: [], hypotheses: [], conclusion: 'ok',
        confidence: 0.8, rounds: 1, totalDurationMs: 1, ...(knowledgeUse ? {knowledgeUse: knowledgeUse as never} : {}),
        analysisReceipt: {schemaVersion: 1, runId: 'run', sessionId: 'session-knowledge', traceId: 'trace-knowledge',
          mode: 'fast', resolvedMode: 'quick', providerId: null, generatedAt: 1,
          traceEvidence: {sqlCount: 0, skillCount: 0, dataEnvelopeCount: 0, artifactCount: 0, evidenceRefCount: 0},
          nonEvidenceContext: {frontendPrequeryCount: 0, memoryHintCount: 0, conversationContextCount: 0, strategyHintCount: 0,
            ...(knowledgeUse ? {knowledgeReferenceCount: 2} : {})},
          claimAudit: {totalClaims: 0, verifiedClaims: 0, unsupportedClaims: 0, uncertainClaims: 0},
          qualityGates: {finalReportContract: 'not_applicable', claimVerification: 'not_applicable',
            identityResolution: 'not_applicable'}, outputs: {}}},
    });
    const html = reportFor({schemaVersion: 'knowledge_use@1',
      sources: [{knowledgeBaseId: base, kind: 'document_collection', generation: `dc_${'1'.repeat(32)}`, deliveredReferenceCount: 2}],
      citations: [
        {citation: 'kb:render/fence.md#L2-L3', relativePath: 'render/fence.md', lineRange: {start: 2, end: 3},
          status: 'located', knowledgeBaseId: base, referenceId: 'kref-00000000-0000-4000-8000-000000000000'},
        {citation: 'kb:render/<b>.md#L1', relativePath: 'render/<b>.md', lineRange: {start: 1, end: 1}, status: 'unmatched'},
      ]});
    expect(html).toContain('Internal Knowledge Used');
    expect(html).toContain('background, not trace evidence');
    expect(html).toContain('kb:render/fence.md#L2-L3');
    expect(html).toContain('Located only; full text not delivered in this run');
    expect(html).toContain('Not returned in this run');
    expect(html).toContain('2 reference(s) delivered');
    expect(html).toContain('Knowledge references');
    expect(html).not.toContain('<b>.md');
    // Not recorded, or not a valid record: no section and no receipt row.
    for (const absent of [undefined, {schemaVersion: 'knowledge_use@1', sources: [{knowledgeBaseId: '../x'}], citations: []}]) {
      const other = reportFor(absent);
      expect(other).not.toContain('Internal Knowledge Used');
    }
    expect(reportFor()).not.toContain('Knowledge references');
  });

  test('renders partial warning for degraded agent results', () => {
    const generator = new HTMLReportGenerator();
    const message = '最终结果质量闸门发现 provider 没有产出可独立交付的完整结论';
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-partial',
      query: '分析启动慢',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [],
      result: {
        sessionId: 'session-partial',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: '## 综合结论\n\n阶段摘要',
        confidence: 0.55,
        rounds: 1,
        totalDurationMs: 1000,
        partial: true,
        terminationMessage: message,
      },
    });

    expect(html).toContain('结果完整性提示');
    expect(html).toContain(message);
  });

  test('renders query review sidecar in data envelope section', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-query-review',
      query: '分析线程状态',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [makeEnvelopeWithQueryReview()],
      result: {
        sessionId: 'session-query-review',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('Query Review');
    expect(html).toContain('qr:execute_sql:report');
    expect(html).toContain('thread_state');
    expect(html).toContain('safe-duration-boundary');
  });

  test('renders analysis receipt aggregate audit section', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-receipt',
      query: '分析启动慢',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [],
      result: {
        sessionId: 'session-receipt',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
        analysisReceipt: {
          schemaVersion: 1,
          runId: 'run-receipt',
          sessionId: 'session-receipt',
          traceId: 'trace-receipt',
          mode: 'fast',
          resolvedMode: 'quick',
          adaptiveRouting: routeAdaptiveEvidencePreflight({
            requestedMode: 'fast',
            resolvedMode: 'quick',
            classifierIntent: 'deterministic_direct_evidence',
            classifierSource: 'hard_rule',
            hardObligations: [],
            outputCap: 2_048,
          }),
          providerId: null,
          generatedAt: 1,
          traceEvidence: {
            sqlCount: 2,
            skillCount: 1,
            dataEnvelopeCount: 3,
            artifactCount: 1,
            evidenceRefCount: 4,
          },
          nonEvidenceContext: {
            frontendPrequeryCount: 1,
            memoryHintCount: 2,
            conversationContextCount: 3,
            strategyHintCount: 4,
          },
          claimAudit: {
            totalClaims: 5,
            verifiedClaims: 4,
            unsupportedClaims: 1,
            uncertainClaims: 0,
          },
          qualityGates: {
            finalReportContract: 'passed',
            claimVerification: 'partial',
            identityResolution: 'not_applicable',
          },
          outputs: {
            reportId: 'report-receipt',
            resultSnapshotId: 'snapshot-receipt',
          },
          capabilityManifest: {
            schemaVersion: 'capability_manifest_attribution@1',
            resolution: {
              status: 'ready',
              manifestId: 'manifest&lt;unsafe',
              contentHash: 'hash\"unsafe',
              manifestSchemaVersion: 'capability_manifest@1',
              traceFingerprintSha256: 'trace>unsafe',
              traceProcessor: {
                source: 'custom',
                binarySha256: 'processor<script>alert(1)</script>',
              },
            },
            probeCache: {hits: 3, misses: 1, bypasses: 2, keyHash: 'must-not-render'},
          },
          traceSummary: {
            schemaVersion: 'trace_summary_attribution@1',
            status: 'ready',
            specId: 'smartperfetto.core.v1<script>alert(2)</script>',
            specDigestSha256: '1'.repeat(64),
            traceFingerprintSha256: '2'.repeat(64),
            traceProcessor: {source: 'custom', binarySha256: '3'.repeat(64)},
            resultDigestSha256: '4'.repeat(64),
            availableMetricIds: ['metric_a'],
            missingMetricIds: ['metric_b'],
          },
        },
        uiActionProposals: [
          {
            schemaVersion: 1,
            id: 'ui-open_evidence_table-1',
            kind: 'open_evidence_table',
            title: '打开启动证据表',
            reason: '查看支撑结论的原始证据行',
            source: {
              evidenceRefId: 'data:startup:summary:123',
              artifactId: 'artifact-startup',
              skillId: 'startup_analysis',
            },
            payload: {
              artifactId: 'artifact-startup',
              evidenceRefId: 'data:startup:summary:123',
            },
            requiresConfirmation: true,
          },
          {
            schemaVersion: 1,
            id: 'ui-pin_evidence-1',
            kind: 'pin_evidence',
            title: '保存启动证据快照',
            reason: '保存到当前会话',
            source: {evidenceRefId: 'data:startup:summary:123'},
            payload: {evidenceRefId: 'data:startup:summary:123'},
            requiresConfirmation: true,
          },
        ],
      },
    });

    expect(html).toContain('分析回执');
    expect(html).toContain('Trace 证据');
    expect(html).toContain('Evidence refs');
    // A receipt written before the reference/proof split renders without those rows.
    expect(html).toContain('<span>断言总数</span><span>5</span>');
    expect(html).toContain('<span>未支持</span><span>1</span>');
    expect(html).not.toContain('<span>引用匹配</span>');
    expect(html).toContain('report-receipt');
    expect(html).toContain('snapshot-receipt');
    expect(html).toContain('Capability Manifest');
    expect(html).toContain('manifest&amp;lt;unsafe');
    expect(html).toContain('hash&quot;unsafe');
    expect(html).toContain('trace&gt;unsafe');
    expect(html).toContain('processor&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Hits');
    expect(html).not.toContain('must-not-render');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('Trace Summary');
    expect(html).toContain('自适应路由');
    expect(html).toContain('L0 → L0');
    expect(html).toContain('deterministic_direct_evidence');
    expect(html).toContain('2048');
    expect(html).toContain('smartperfetto.core.v1&lt;script&gt;alert(2)&lt;/script&gt;');
    expect(html).toContain('metric_a');
    expect(html).toContain('metric_b');
    expect(html).not.toContain('<script>alert(2)</script>');
    expect(html).toContain('UI 动作提案');
    expect(html).toContain('收藏证据');
    expect(html).toContain('打开启动证据表');
    expect(html).toContain('artifact-startup');
    expect(html).not.toContain('SELECT ');
  });

  test.each([
    ['Unavailable', 'unavailable', 'identity_resolution_failed'],
    ['Failed', 'failed', 'capability_manifest_build_failed'],
  ] as const)('renders fixed capability %s reason without detail codes', (_label, status, reason) => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-capability-status',
      query: 'analyze',
      timestamp: 1,
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [],
      result: {
        sessionId: 'session-capability-status',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 1,
        rounds: 1,
        totalDurationMs: 1,
        analysisReceipt: {
          schemaVersion: 1,
          runId: 'run-capability-status',
          sessionId: 'session-capability-status',
          traceId: 'trace-capability-status',
          mode: 'full',
          resolvedMode: 'full',
          providerId: null,
          generatedAt: 1,
          traceEvidence: {sqlCount: 0, skillCount: 0, dataEnvelopeCount: 0, artifactCount: 0, evidenceRefCount: 0},
          nonEvidenceContext: {frontendPrequeryCount: 0, memoryHintCount: 0, conversationContextCount: 0, strategyHintCount: 0},
          claimAudit: {totalClaims: 0, verifiedClaims: 0, unsupportedClaims: 0, uncertainClaims: 0,
            referencesMatchedClaims: 0, propositionProvedClaims: 0},
          qualityGates: {finalReportContract: 'not_applicable', claimVerification: 'not_applicable', identityResolution: 'not_applicable'},
          outputs: {},
          capabilityManifest: {
            schemaVersion: 'capability_manifest_attribution@1',
            resolution: status === 'unavailable'
              ? {status, reason, detailCode: 'must_not_render'}
              : {status, reason},
            probeCache: {hits: 0, misses: 0, bypasses: 1},
          },
        },
      },
    });

    expect(html).toContain(reason);
    expect(html).not.toContain('must_not_render');
    expect(html).toContain('<span>引用匹配</span><span>0</span>');
    expect(html).toContain('<span>命题证明</span><span>0</span>');
  });

  test('keeps legacy quantities literal without declared units', () => {
    const generator = new HTMLReportGenerator() as any;
    expect(generator.formatLayeredCellValue(1338654478, 'dur_ns')).toBe('1338654478');
    expect(generator.formatLayeredCellValue(1500, 'startup_time_ms')).toBe('1500');
  });

  test('renders ordered conversation timeline in report', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-2',
      query: '分析启动慢',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      conversationTimeline: [
        {
          eventId: 'evt-2',
          ordinal: 2,
          phase: 'tool',
          role: 'agent',
          text: '执行关键 SQL',
          timestamp: Date.now(),
          sourceEventType: 'tool_call',
        },
        {
          eventId: 'evt-1',
          ordinal: 1,
          phase: 'progress',
          role: 'system',
          text: '进入阶段 discovery',
          timestamp: Date.now() - 10,
          sourceEventType: 'stage_transition',
        },
      ],
      dataEnvelopes: [],
      result: {
        sessionId: 'session-2',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.9,
        rounds: 1,
        totalDurationMs: 800,
      },
    });

    expect(html).toContain('对话时间线</h2>');
    expect(html).toContain('#1');
    expect(html).toContain('#2');
    expect(html).toContain('进入阶段 discovery');
    expect(html).toContain('执行关键 SQL');
    expect(html.indexOf('进入阶段 discovery')).toBeLessThan(html.indexOf('执行关键 SQL'));
  });

  test('renders legacy duration_us format as ms', () => {
    const generator = new HTMLReportGenerator() as any;
    const formatted = generator.formatCellValueFromDefinition(
      1910,
      { name: 'ttid_us', type: 'duration', format: 'duration_us', unit: 'us' },
      null
    );
    expect(formatted).toContain('1.91 ms');
    expect(formatted).not.toContain('μs');
  });

  test('renders summary DataEnvelope provenance and metrics', () => {
    const generator = new HTMLReportGenerator();
    const summaryEnvelope: DataEnvelope = {
      meta: {
        type: 'sql_result',
        version: '2.0.0',
        source: 'execute_sql',
        timestamp: Date.now(),
        evidenceRefId: 'data:sql_summary:reference:trace-hash:query-hash:tool-hash',
        traceSide: 'reference',
        paneSide: 'right',
        traceId: 'trace-ref',
        queryHash: 'query-hash',
        sourceToolCallId: 'execute_sql_on:1:params_hash:reference',
        paramsHash: 'params_hash',
        planPhaseId: 'p1',
        planPhaseTitle: 'Compare baseline',
        planPhaseGoal: 'Summarize reference trace',
        producerReason: '执行参考 Trace SQL，验证对比差异。',
      },
      display: {
        layer: 'overview',
        format: 'summary',
        title: 'Reference SQL Summary',
      },
      data: {
        summary: {
          title: 'SQL Summary (10 rows)',
          content: 'Total rows: 10',
          metrics: [
            { label: 'total_rows', value: 10, severity: 'info' },
          ],
        },
      } as any,
    };

    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-4',
      query: '对比参考 trace',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [summaryEnvelope],
      result: {
        sessionId: 'session-4',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('Reference SQL Summary');
    expect(html).toContain('右侧/参考 Trace');
    expect(html).toContain('来源: execute_sql');
    expect(html).toContain('DataEnvelope.overview');
    expect(html).toContain('阶段: p1 Compare baseline');
    expect(html).toContain('用途: 执行参考 Trace SQL，验证对比差异。');
    expect(html).toContain('技术细节（默认收起）');
    expect(html).toContain('data:sql_summary:reference:trace-hash:query-hash:tool-hash');
    expect(html).toContain('execute_sql_on:1:params_hash:reference');
    expect(html).toContain('total_rows');
    expect(html).toContain('10');
    expect(html).toContain('smartperfetto-report-layout-fix-v5');
    expect(html).toContain('grid-template-columns: repeat(auto-fit, minmax(180px, 1fr))');
    expect(html).toContain('.header .meta .badge');
    expect(html).toContain('.summary-box .metric-card .metric-label');
    expect(html).toContain('.summary-box .metric-card .metric-value');
    expect(html).toMatch(
      /\.summary-box \.metric-card \.metric-value \{[\s\S]*?font-size: 14px;/,
    );
    expect(html).toMatch(
      /\.metric-card \.value,[\s\S]*?font-size: 20px;/,
    );
    expect(html).toContain('class="report-metric-table"');
    expect(html).toContain('<th>指标</th><th>数值</th>');
    expect(html).not.toContain('无汇总数据');
  });

  test('labels a DataEnvelope whose trace side is stamped only in its provenance', () => {
    const envelope = {
      meta: {type: 'sql_result', version: '2.0.0', source: 'execute_sql', timestamp: 1},
      traceProvenance: {traceId: 'trace-ref', traceSide: 'reference', paneSide: 'right'},
      display: {layer: 'overview', format: 'summary', title: 'Provenance-marked summary'},
      data: {summary: {title: 'SQL Summary', content: 'Total rows: 1', metrics: []}},
    } as unknown as DataEnvelope;

    const html = new HTMLReportGenerator().generateAgentDrivenHTML({
      traceId: 'trace-current', query: 'compare', timestamp: 1, hypotheses: [], dialogue: [],
      dataEnvelopes: [envelope],
      result: {sessionId: 'session-p', success: true, findings: [], hypotheses: [], conclusion: 'ok',
        confidence: 0.8, rounds: 1, totalDurationMs: 1},
    } as any);

    expect(html).toContain('Provenance-marked summary');
    expect(html).toContain('右侧/参考 Trace');
  });

  test('renders every claim, reference, verifier issue and identity without preview-only tails', () => {
    const claims = Array.from({length: 4}, (_, i) => ({id: `claim-${i}`, text: `Full claim ${i}`,
      references: Array.from({length: 2}, (_, j) => ({evidenceRefId: `evidence-${i}-${j}`,
        sourceToolCallId: `tool-${i}-${j}`, column: 'value', value: j, rowIndex: j}))}));
    const data = claimDetailReport({claims});
    data.result.claimSupport = claims.map((claim): ClaimSupportV1 => ({claimId: claim.id, text: claim.text,
      kind: 'categorical', anchors: [], supportLevel: 'partial'}));
    data.result.claimVerificationResult = {
      schemaVersion: 'claim_verifier@2', status: 'failed', policy: 'record_only', passed: false,
      checkedClaimCount: 4, unsupportedClaimCount: 1,
      claimResults: claims.map((claim, i) => ({claimId: claim.id, status: i === 3 ? 'unsupported' : 'partial'})),
      issues: Array.from({length: 13}, (_, i) => ({claimId: 'claim-3', severity: 'error',
        code: `missing-${i}`, message: `Visible verifier issue ${i}`})),
    } as any;
    data.result.identityResolutions = Array.from({length: 9}, (_, i): IdentityResolutionV1 => ({
      version: 'identity_contract@1', identityRefId: `identity-${i}`, status: 'missing',
      target: {traceId: 'trace-details', source: 'selection', processName: `process-${i}`},
      processes: [], threads: [], warnings: [],
    }));

    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(html).toContain('href="#report-verification"');
    expect(html.match(/id="report-verification"/g)).toHaveLength(1);
    expect(html).toContain('Full claim 3');
    expect(html).toContain('evidence-3-1');
    expect(html).toContain('tool-3-1');
    expect(html).toContain('Visible verifier issue 12');
    expect(html).toContain('identity-8');
    expect(html).toContain('证据不支持 (unsupported)');
    expect(html).not.toContain('条断言未展开');
    expect(html).not.toContain('条引用未展开');
    expect(data.result.conclusion).toBe('Keep the original conclusion.');
  });

  test('renders a long conclusion through its final table row and all 240 claim references', () => {
    const claims = Array.from({length: 240}, (_, index) => ({id: `phase-${index}`, kind: 'numeric',
      text: `Phase ${index} took ${index + 0.125} ms.`,
      references: [{evidenceRefId: `data:phase-${index}`, sourceToolCallId: `tool:phase-${index}`,
        rowIndex: index + 1000, column: 'duration_ms', value: index + 0.125}]}));
    const body = claims.map(claim => `${claim.text} This phase is scoped to its original investigation interval. ` +
      'Overlapping work cannot be summed into the launch total, and its cause remains unresolved.\n').join('\n') +
      '\n| Final finding | Duration (ms) |\n| --- | ---: |\n| TAIL_PHASE_239 | 239.125 |\n\n' +
      'TAIL_LIMITATION: A measured duration does not establish the cause of this phase.';
    const data = claimDetailReport({claims});
    data.result.conclusion = body;
    data.result.claimVerificationResult = {schemaVersion: 'claim_verifier@2', status: 'not_checked',
      policy: 'record_only', passed: false, checkedClaimCount: 0, unsupportedClaimCount: 0,
      claimResults: [], issues: []};
    expect(body.length).toBeGreaterThan(40_000);
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);

    expect(html).toMatch(/<td[^>]*>TAIL_PHASE_239<\/td>/);
    expect(html).toContain('TAIL_LIMITATION: A measured duration does not establish the cause of this phase.');
    expect(html.match(/class="claim-source-card"/g)).toHaveLength(240);
    expect(html).toContain('Phase 239 took 239.125 ms.');
    expect(html).toContain('data:phase-239');
    expect(html).toContain('tool:phase-239');
    expect(html).toContain('未核验');
    expect(data.result.conclusion).toBe(body);
    expect(data.result.conclusionContract).toEqual({claims});
    expect(data.result.claimVerificationResult.passed).toBe(false);
  });

  test('names why claims were not checked, including closed triage detail codes', () => {
    const data = claimDetailReport({claims: [{id: 'claim-0', text: 'Unchecked claim', references: []}]});
    data.result.claimVerificationResult = {
      schemaVersion: 'claim_verifier@2', status: 'not_checked', policy: 'record_only', passed: false,
      checkedClaimCount: 0, unsupportedClaimCount: 0, claimResults: [], issues: [],
      notCheckedReason: 'invalid_declarations', notCheckedDetail: 'invalid_relation_proposal:invalid_kind,invalid_semantics',
    } as any;

    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(html).toContain('断言核验: 未核验 — 无结构化断言（结论声明格式无效，断言未进入核验：invalid_relation_proposal:invalid_kind,invalid_semantics）');
  });

  test('keeps formal reference roles and complete values visible without raw diagnostic bundles', () => {
    const longValue = 'value-'.repeat(40) + 'TAIL_MARKER';
    const data = claimDetailReport({claims: [{id: 'all-roles', text: 'Source and Trace references',
      references: [null, '', 0, false, undefined].map((value, rowIndex) => ({
        evidenceRefId: `value-kind-${rowIndex}`, column: 'value', value, rowIndex,
      })),
      artifactRefs: [{artifactId: 'artifact-late', rowSelector: {nested: {longValue}}}],
      relationRefs: ['proposal:relation-late'],
      semantics: {schemaVersion: 'claim_semantics@1', predicate: 'source.location', polarity: 'affirmed',
        discourse: 'asserted', quantifier: 'one', modality: 'certain', scope: {population: 'cited_rows',
        subjectRefs: [{sourceToolCallId: 'subject-tool', column: 'detail', value: longValue}],
        objectRefs: [{sourceArtifactId: 'object-artifact', column: 'html', value: '<script>unsafe</script>'}],
      }, source: {sourceReferenceId: 'source-location', filePath: 'src/Source.kt', lineRange: {start: 1, end: 4}}},
      rawDeclaration: 'PRIVATE_RAW_DECLARATION_CANARY', rawSemantics: {text: 'PRIVATE_RAW_SEMANTICS_CANARY'},
    }]});
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    for (const text of ['artifact-late', 'proposal:relation-late', 'subject-tool', 'object-artifact',
      'source-location', 'src/Source.kt', 'TAIL_MARKER', '主体引用', '客体引用', '制品引用', '关系引用']) {
      expect(html).toContain(text);
    }
    for (const text of ['null', '&quot;&quot;', '<code>value</code>=0', 'false']) expect(html).toContain(text);
    expect(html).toContain('&lt;script&gt;unsafe&lt;/script&gt;');
    expect(html).not.toContain('<script>unsafe</script>');
    expect(html).not.toContain('PRIVATE_RAW_DECLARATION_CANARY');
    expect(html).not.toContain('PRIVATE_RAW_SEMANTICS_CANARY');
  });

  test.each(['malformed', 'cyclic', 'accessor'])('retains the body without bypassing an unavailable %s evidence projection', shape => {
    const claim: Record<string, unknown> = {id: 'UNSAFE_DETAIL_CANARY', text: 'UNSAFE_DETAIL_CANARY', references: []};
    const contract: Record<string, unknown> = {claims: [claim]};
    let accessed = false;
    if (shape === 'malformed') claim.references = 'invalid';
    if (shape === 'cyclic') claim.artifactRefs = [{artifactId: 'artifact', rowSelector: {cycle: claim}}];
    if (shape === 'accessor') Object.defineProperty(contract, 'claims', {enumerable: true, get: () => {
      accessed = true;
      throw new Error('do not execute persisted accessors');
    }});
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(claimDetailReport(contract));
    expect(html).toContain('Keep the original conclusion.');
    expect(html).toContain('href="#report-verification"');
    expect(html.match(/id="report-verification"/g)).toHaveLength(1);
    expect(html).toContain('核验详情不可用');
    expect(html).not.toContain('UNSAFE_DETAIL_CANARY');
    expect(accessed).toBe(false);
  });

  test('does not execute evidence accessors while adapting report claims', () => {
    const data = claimDetailReport({claims: [{id: 'claim', text: 'CLAIM_ACCESSOR_CANARY', references: []}]});
    let accessed = false;
    Object.defineProperty(data.result, 'claimSupport', {enumerable: true, get: () => {
      accessed = true;
      throw new Error('do not execute evidence accessors');
    }});
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(accessed).toBe(false);
    expect(html).toContain('Keep the original conclusion.');
    expect(html).toContain('核验详情不可用');
    expect(html).not.toContain('CLAIM_ACCESSOR_CANARY');
  });

  test('does not execute investigation accessors outside the closed evidence projection', () => {
    const data = claimDetailReport({claims: []});
    let accessed = false;
    for (const field of ['deliveryAssurance', 'investigationAssessment'] as const) {
      Object.defineProperty(data.result, field, {enumerable: true, get: () => {
        accessed = true;
        throw new Error('do not execute persisted accessors');
      }});
    }
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(accessed).toBe(false);
    expect(html).toContain('Keep the original conclusion.');
    expect(html).toContain('系统调查覆盖: 尚未核验');
  });

  test('prefers canonical claims over legacy aliases without merging them', () => {
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(claimDetailReport({
      claims: [{id: 'canonical', text: 'CANONICAL_CLAIM', references: []}],
      claim_refs: [{claim_id: 'legacy', claim: 'LEGACY_ALIAS_CANARY', evidence_refs: []}],
    }));
    expect(html).toContain('CANONICAL_CLAIM');
    expect(html).not.toContain('LEGACY_ALIAS_CANARY');
  });

  test.each(['multiple', 'malformed', 'cyclic', 'accessor'])('rejects ambiguous or invalid %s legacy claims without losing the body', shape => {
    const claim: Record<string, unknown> = {claim_id: 'legacy', claim: 'LEGACY_ALIAS_CANARY', evidence_refs: []};
    const contract: Record<string, unknown> = {claim_refs: [claim]};
    let accessed = false;
    if (shape === 'multiple') contract.claimRefs = [claim];
    if (shape === 'malformed') claim.evidence_refs = 'invalid';
    if (shape === 'cyclic') claim.evidence_refs = [{row_selector: {loop: claim}}];
    if (shape === 'accessor') Object.defineProperty(claim, 'claim', {enumerable: true, get: () => {
      accessed = true;
      return 'LEGACY_ALIAS_CANARY';
    }});
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(claimDetailReport(contract));
    expect(html).toContain('Keep the original conclusion.');
    expect(html).toContain('核验详情不可用');
    expect(html).not.toContain('LEGACY_ALIAS_CANARY');
    expect(accessed).toBe(false);
  });

  test('renders known legacy references while ignoring unknown raw fields', () => {
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(claimDetailReport({claim_refs: [{
      claim_id: 'legacy', claim: 'Legacy formal claim', evidence_refs: [{col: 'metric', value: 0}],
      rawDeclaration: 'LEGACY_RAW_CANARY',
    }]}));
    expect(html).toContain('Legacy formal claim');
    expect(html).toContain('<code>metric</code>=0');
    expect(html).not.toContain('LEGACY_RAW_CANARY');
  });

  test('renders complete captured evidence, proof and resolved identities from the shared formal projection', () => {
    const data = claimDetailReport({claims: [{id: 'detail-claim', text: 'Metric did not match', references: []}]});
    const anchor: EvidenceAnchorV1 = {
      anchorId: 'anchor-detail', version: 'evidence_contract@1', evidenceRefId: 'evidence-detail',
      context: {traceId: 'trace-details', producerKind: 'execute_sql', sourceToolCallId: 'detail-tool'},
      cells: [{column: 'metric', value: 1, actualValue: 0, rowIndex: 0},
        {column: 'wait', value: null, actualValue: null, isSqlNull: true},
        {column: 'flag', value: false, actualValue: false, rowSelector: {rawReferences: 'legitimate-selector-data'}}],
      missing: false, rootCauseBoundary: 'root-cause-boundary-detail',
    };
    Object.assign(anchor, {rawReferences: 'RAW_ANCHOR_CANARY'});
    data.result.claimSupport = [{claimId: 'detail-claim', text: 'Metric did not match', kind: 'numeric',
      anchors: [anchor], relationAnchors: [{...anchor, anchorId: 'relation-anchor-detail'}],
      supportLevel: 'unsupported', relationEvaluation: 'candidate', inferenceReason: 'inference-boundary-detail',
      relations: [{schemaVersion: 'evidence_relation@1', id: 'relation-detail', kind: 'derived',
        direction: 'subject_to_object', verificationStatus: 'candidate', reasonCode: 'derived_not_verified',
        subjectAnchorId: 'anchor-detail', directEvidenceAnchorIds: ['anchor-detail'], supportLevel: 'inference'}],
    }];
    data.result.claimVerificationResult = {
      schemaVersion: 'claim_verifier@2', status: 'failed', policy: 'record_only', passed: false,
      checkedClaimCount: 1, unsupportedClaimCount: 1, issues: [],
      claimResults: [{claimId: 'detail-claim', status: 'unsupported',
        referenceCells: [{anchorId: 'anchor-detail', evidenceRefId: 'evidence-detail',
          column: 'metric', status: 'value_mismatch', message: 'cell-verification-detail'}],
        deterministicProof: {kind: 'numeric_cell', status: 'rejected', reason: 'finite-proof-detail',
          anchorIds: ['anchor-detail'], evidenceRefIds: ['evidence-detail'], nativeRows: [{
            anchorId: 'anchor-detail', evidenceRefId: 'evidence-detail', captureId: 'witness-capture-detail',
            traceId: 'trace-details', traceSide: 'current', relation: 'sched', idColumn: 'id', id: 0,
            schemaFingerprint: 'a'.repeat(64),
          }]},
        propositionCoverage: {status: 'none', covered: [], uncovered: ['metric'], reason: 'projection-coverage-detail'},
      }],
    };
    data.result.identityResolutions = [{version: 'identity_contract@1', identityRefId: 'identity-detail',
      target: {traceId: 'trace-details', processName: 'requested-process', source: 'selection'}, status: 'weak',
      processes: [{upid: 42, processName: 'resolved-process-detail', startTs: 0,
        matchSources: ['process-match-detail'], confidence: 0}],
      threads: [{utid: 43, threadName: 'resolved-thread-detail', owningUpid: 42,
        matchSources: ['thread-match-detail'], confidence: 0}],
      warnings: ['identity-warning-detail'], recommendedParams: {upid: 42, includePeer: false},
    }];
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    for (const value of ['relation-anchor-detail', 'relation-detail', 'inference-boundary-detail',
      'root-cause-boundary-detail', 'cell-verification-detail', 'finite-proof-detail', 'witness-capture-detail',
      'projection-coverage-detail', 'resolved-process-detail', 'resolved-thread-detail',
      'process-match-detail', 'thread-match-detail', 'identity-warning-detail', 'legitimate-selector-data']) {
      expect(html).toContain(value);
    }
    expect(html).toContain('<code>null</code>');
    expect(html).toContain('<code>false</code>');
    expect(html).toContain('<code>0</code>');
    expect(html).not.toContain('RAW_ANCHOR_CANARY');
  });

  test('does not present an ambiguous verifier or mismatched source tuple as verified', () => {
    const data = claimDetailReport({claims: [{id: 'duplicate', text: 'Ambiguous claim',
      references: [{evidenceRefId: 'actual-evidence', sourceToolCallId: 'wrong-tool', sourceRef: '表 1'}]}]});
    data.result.claimVerificationResult = {schemaVersion: 'claim_verifier@2', status: 'passed', passed: true,
      checkedClaimCount: 1, unsupportedClaimCount: 0, policy: 'record_only', issues: [],
      claimResults: [{claimId: 'duplicate', status: 'verified'}, {claimId: 'duplicate', status: 'verified'}]} as any;
    data.dataEnvelopes = [createDataEnvelope({columns: ['value'], rows: [[1]]}, {
      type: 'sql_result', source: 'execute_sql', title: 'Actual table',
      evidenceRefId: 'actual-evidence', sourceToolCallId: 'actual-tool',
    })];
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(html).toContain('未核验 (not_checked)');
    expect(html).toContain('报告中未找到');
    expect(html).not.toContain('已找到来源表</span>');
    expect(html).not.toContain('已验证 (verified)');
  });

  test('does not label a declaration verified when its support text conflicts', () => {
    const data = claimDetailReport({claims: [{id: 'conflict', text: 'Original claim', references: []}]});
    data.result.claimSupport = [{claimId: 'conflict', text: 'A different claim', kind: 'categorical',
      anchors: [], supportLevel: 'verified'}];
    data.result.claimVerificationResult = {schemaVersion: 'claim_verifier@2', status: 'passed', passed: true,
      checkedClaimCount: 1, unsupportedClaimCount: 0, policy: 'record_only', issues: [],
      claimResults: [{claimId: 'conflict', status: 'verified'}]};
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(html).toContain('Original claim');
    expect(html).toContain('A different claim');
    expect(html).toContain('未核验 (not_checked)');
    expect(html).not.toContain('已验证 (verified)');
  });

  test('retains all nested detail rows behind the existing table expansion', () => {
    const data = claimDetailReport({claims: []});
    // Match SkillExecutor.convertDisplayResultsToSections' live legacy object-row shape.
    data.dataEnvelopes = [createDataEnvelope({columns: ['id'], rows: [[1]], expandableData: [{
      item: {id: 1}, result: {success: true, sections: {work: {title: 'Detailed work', format: 'table' as const,
        columns: ['label', 'constant_flag', 'constant_count', 'constant_detail'],
        data: Array.from({length: 25}, (_, i) => ({label: `complete-detail-row-${i + 1}`,
          constant_flag: false, constant_count: 0, constant_detail: 'constant-detail-marker'})),
      }}},
    }]}, {type: 'sql_result', source: 'execute_sql', title: 'Details'}) as unknown as DataEnvelope];
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(html).toContain('complete-detail-row-25');
    expect(html).toContain('constant-detail-marker');
    expect(html).toContain('<strong>false</strong>');
    expect(html).toContain('<strong>0</strong>');
    expect(html).toContain('toggleExpandableRow');
    expect(html).not.toContain('... 还有 5 条');
  });

  test('keeps the conclusion when a malformed non-scalar reference invalidates evidence presentation', () => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const data = claimDetailReport({claims: [{id: 'bad-value', text: 'Keep this claim visible', references: [
      {column: 'bad', value: cycle}, {column: 'good', value: false},
    ]}]});
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(html).toContain('Keep the original conclusion.');
    expect(html).toContain('核验详情不可用');
    expect(html).not.toContain('Keep this claim visible');
  });

  test('renders structured conclusion claim references in report', () => {
    const generator = new HTMLReportGenerator();
    const evidenceRefId = 'data:sql_table:current:trace-hash:query-hash:tool-hash';
    const sourceToolCallId = 'execute_sql:7:params_hash';
    const envelope: DataEnvelope = {
      meta: {
        type: 'sql_result',
        version: '2.0.0',
        source: 'execute_sql',
        timestamp: Date.now(),
        evidenceRefId,
        sourceToolCallId,
      },
      display: {
        layer: 'list',
        format: 'table',
        title: 'Frame duration table',
        columns: [
          { name: 'frame_id', label: '帧 ID', type: 'number' as any },
          { name: 'dur_ms', label: '帧耗时', type: 'number' as any },
        ],
      },
      data: {
        columns: ['frame_id', 'dur_ms'],
        rows: [[1435508, 45.6]],
      } as any,
    };

    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-claim',
      query: '解释掉帧来源',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [envelope],
      result: {
        sessionId: 'session-claim',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: '帧 1435508 耗时 45.6ms。',
        conclusionContract: {
          schemaVersion: 'conclusion_contract_v1',
          mode: 'focused_answer',
          conclusions: [],
          clusters: [],
          evidenceChain: [],
          claim_refs: [{
            claim_id: 'Q1',
            conclusion_id: 'C1',
            claim: '帧 1435508 耗时 45.6ms。',
            evidence_refs: [{
              evidence_ref_id: evidenceRefId,
              source_ref: '表 1',
              tool_call_id: sourceToolCallId,
              row_index: 0,
              row_selector: { frame_id: 1435508 },
              col: 'dur_ms',
              value: 45.6,
            }],
          }],
          uncertainties: [],
          nextSteps: [],
        },
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('逐条结论与证据');
    expect(html).toContain('Q1 / C1');
    expect(html).toContain('帧 1435508 耗时 45.6ms。');
    expect(html).toContain('报告来源: 数据表 1 · Frame duration table');
    expect(html).toContain('行号: 0 / 行选择器: frame_id=1435508');
    expect(html).toContain('<code>dur_ms</code>=45.6');
    expect(html).toContain('已找到来源表');
  });

  test('marks duplicate claim evidence refs as ambiguous unless tool call disambiguates them', () => {
    const generator = new HTMLReportGenerator();
    const evidenceRefId = 'data:sql_table:duplicate';
    const firstEnvelope: DataEnvelope = {
      meta: {
        type: 'sql_result',
        version: '2.0.0',
        source: 'execute_sql',
        timestamp: Date.now(),
        evidenceRefId,
        sourceToolCallId: 'execute_sql:1:params',
      },
      display: {
        layer: 'list',
        format: 'table',
        title: 'First duplicate table',
      },
      data: {
        columns: ['value'],
        rows: [[1]],
      } as any,
    };
    const secondEnvelope: DataEnvelope = {
      ...firstEnvelope,
      meta: {
        ...firstEnvelope.meta,
        sourceToolCallId: 'execute_sql:2:params',
      },
      display: {
        ...firstEnvelope.display,
        title: 'Second duplicate table',
      },
      data: {
        columns: ['value'],
        rows: [[2]],
      } as any,
    };

    const ambiguousHtml = generator.generateAgentDrivenHTML({
      traceId: 'trace-claim-duplicate',
      query: '解释重复来源',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [firstEnvelope, secondEnvelope],
      result: {
        sessionId: 'session-claim-duplicate',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: '值为 2。',
        conclusionContract: {
          claims: [{
            id: 'Q1',
            text: '值为 2。',
            references: [{ evidence_ref_id: evidenceRefId, column: 'value', value: 2 }],
          }],
        },
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(ambiguousHtml).toContain('来源不唯一');
    expect(ambiguousHtml).toContain('匹配到 2 个来源');

    const disambiguatedHtml = generator.generateAgentDrivenHTML({
      traceId: 'trace-claim-duplicate',
      query: '解释重复来源',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [firstEnvelope, secondEnvelope],
      result: {
        sessionId: 'session-claim-duplicate',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: '值为 2。',
        conclusionContract: {
          claims: [{
            id: 'Q1',
            text: '值为 2。',
            references: [{
              evidence_ref_id: evidenceRefId,
              source_tool_call_id: 'execute_sql:2:params',
              column: 'value',
              value: 2,
            }],
          }],
        },
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(disambiguatedHtml).toContain('报告来源: 数据表 2 · Second duplicate table');
    expect(disambiguatedHtml).toContain('已找到来源表');
    expect(disambiguatedHtml).not.toContain('来源不唯一');
  });

  test('falls back to visible source_ref labels when claim machine ids are missing', () => {
    const generator = new HTMLReportGenerator();
    const envelope: DataEnvelope = {
      meta: {
        type: 'sql_result',
        version: '2.0.0',
        source: 'execute_sql',
        timestamp: Date.now(),
      },
      display: {
        layer: 'list',
        format: 'table',
        title: 'Frame duration table',
      },
      data: {
        columns: ['frame_id', 'dur_ms'],
        rows: [[1435508, 45.6]],
      } as any,
    };

    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-source-ref-only',
      query: '解释掉帧来源',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [envelope],
      result: {
        sessionId: 'session-source-ref-only',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: '帧 1435508 耗时 45.6ms。',
        conclusionContract: {
          claims: [{
            id: 'Q1',
            text: '帧 1435508 耗时 45.6ms。',
            references: [{
              source_ref: '表 1',
              row_index: 0,
              column: 'dur_ms',
              value: 45.6,
            }],
          }],
        },
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('模型标签: <code>表 1</code>');
    expect(html).toContain('报告来源: 数据表 1 · Frame duration table');
    expect(html).toContain('已找到来源表');
    expect(html).not.toContain('缺少机器 ID');
  });

  test('renders text DataEnvelope diagnostics instead of an empty table', () => {
    const generator = new HTMLReportGenerator();
    const diagnosticEnvelope: DataEnvelope = {
      meta: {
        type: 'diagnostic',
        version: '2.0.0',
        source: 'execute_sql',
        timestamp: Date.now(),
        evidenceRefId: 'data:sql_diagnostic:current:trace-hash:query-hash:tool-hash',
        sourceToolCallId: 'execute_sql:1:params_hash',
        planPhaseAttribution: 'inferred',
      },
      display: {
        layer: 'diagnosis',
        format: 'text',
        title: 'SQL execution diagnostic',
      },
      data: {
        text: 'SQL execution did not produce a table: bad sql',
      } as any,
    };

    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-5',
      query: '分析失败 SQL',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [diagnosticEnvelope],
      result: {
        sessionId: 'session-5',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('SQL execution diagnostic');
    expect(html).toContain('SQL execution did not produce a table: bad sql');
    expect(html).not.toContain('阶段归因: inferred');
    expect(html).toContain('data:sql_diagnostic:current:trace-hash:query-hash:tool-hash');
    expect(html).toContain('execute_sql:1:params_hash');
    expect(html).not.toContain('无数据');
  });

  test('renders skipped and failed steps as not observed instead of an empty table', () => {
    const generator = new HTMLReportGenerator();
    const tableEnvelope = (stepId: string, meta: Partial<DataEnvelope['meta']>): DataEnvelope => ({
      meta: {type: 'skill_result', version: '2.0.0', source: 'click_response_analysis', timestamp: Date.now(),
        skillId: 'click_response_analysis', stepId, ...meta},
      display: {layer: 'list', format: 'table', title: stepId},
      data: {columns: ['event_count'], rows: []},
    });
    const render = (outputLanguage: 'zh-CN' | 'en') => generator.generateAgentDrivenHTML({
      traceId: 'trace-skip',
      query: '分析点击响应',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      outputLanguage,
      dataEnvelopes: [
        tableEnvelope('input_events', {executionStatus: 'skipped',
          executionMessage: 'Step skipped: its condition was not met (${has_input} > 0)'}),
        tableEnvelope('optional_probe', {executionStatus: 'optional_error', executionError: 'no such table: android_input_events'}),
      ],
      result: {sessionId: 'session-skip', success: true, findings: [], hypotheses: [], conclusion: 'ok',
        confidence: 0.8, rounds: 1, totalDurationMs: 1000},
    });

    const zh = render('zh-CN');
    expect(zh).toContain('未执行：条件不满足');
    expect(zh).toContain('${has_input} &gt; 0');
    expect(zh).toContain('查询失败');
    expect(zh).toContain('no such table: android_input_events');
    expect(zh).not.toContain('>无数据<');
    expect(zh).not.toContain('0 行');
    const en = render('en');
    expect(en).toContain('Not run: condition not met');
    expect(en).toContain('Query failed');
    expect(en).not.toContain('>No data<');
  });

  test('renders generic SQL DataEnvelope with an explanatory report title and purpose', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-sql',
      query: '分析启动性能',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [{
        meta: {
          type: 'sql_result',
          version: '2.0.0',
          source: 'execute_sql',
          timestamp: Date.now(),
          evidenceRefId: 'data:sql_table:current:trace-hash:query-hash:tool-hash',
          sourceToolCallId: 'execute_sql:9:params_hash',
          traceSide: 'current',
          planPhaseId: 'p3',
          planPhaseTitle: '综合结论',
          producerReason: '执行当前 Trace SQL，验证本阶段的具体数据点。',
        },
        display: {
          layer: 'list',
          format: 'table',
          title: 'SQL Query (2 rows)',
          columns: [
            { name: 'slice_name', type: 'string' as any },
            { name: 'total_ms', type: 'duration' as any, format: 'duration_ms' as any, unit: 'ms' },
            { name: 'self_ms', type: 'duration' as any, format: 'duration_ms' as any, unit: 'ms' },
          ],
        },
        data: {
          columns: ['slice_name', 'total_ms', 'self_ms'],
          rows: [
            ['LoadSimulator_ActivityInit', 710.06, 249.8],
            ['ChaosTask', 15.97, 15.97],
          ],
        } as any,
        sql: 'SELECT slice_name, total_ms, self_ms FROM hot_slices',
      } as any],
      result: {
        sessionId: 'session-sql',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('SQL 结果 · 主线程热点 Slice');
    expect(html).toContain('用途: 定位主线程里真正消耗 self time 的可优化 slice');
    expect(html).toContain('来源: execute_sql');
    expect(html).toContain('阶段: p3 综合结论');
    expect(html).toContain('2 行');
    expect(html).not.toContain('SQL Query (2 rows)');
    expect(html).not.toContain('执行当前 Trace SQL，验证本阶段的具体数据点。');
    expect(html).toContain('data:sql_table:current:trace-hash:query-hash:tool-hash');
    expect(html).toContain('execute_sql:9:params_hash');
    expect(html).toContain('SELECT slice_name, total_ms, self_ms FROM hot_slices');
  });

  test('uses QueryReview purpose as the shared table-purpose contract', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-query-review-purpose',
      query: '分析线程状态',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [makeEnvelopeWithQueryReview()],
      result: {
        sessionId: 'session-query-review-purpose',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 100,
      },
    });

    expect(html).toContain('用途: Review SQL output');
    expect(html).not.toContain('验证综合结论里的具体数据点');
  });

  test('replaces legacy generic English Skill review purpose with observed output shape', () => {
    const generator = new HTMLReportGenerator();
    const envelope = makeEnvelopeWithQueryReview();
    if (envelope.meta.queryReview) {
      envelope.meta.queryReview.purpose =
        'Run Skill startup_analysis to collect structured evidence for this phase.';
    }
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-legacy-query-review-purpose',
      query: 'Analyze startup.',
      timestamp: Date.now(),
      outputLanguage: 'en',
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [envelope],
      result: {
        sessionId: 'session-legacy-query-review-purpose',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 100,
      },
    });

    expect(html).toContain('dur_ms');
    expect(html).not.toContain(
      'Run Skill startup_analysis to collect structured evidence for this phase.',
    );
  });

  test('makes legacy table purposes specific to the table title and returned columns', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-legacy-purpose',
      query: '分析显示配置',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [{
        meta: {
          type: 'skill_result',
          version: '2.0.0',
          source: 'legacy_skill:display_config',
          timestamp: Date.now(),
        },
        display: {
          layer: 'overview',
          format: 'table',
          title: '显示配置',
        },
        data: {
          columns: ['refresh_rate_hz', 'vsync_period_ns'],
          rows: [[120, 8333333]],
        },
      } as DataEnvelope],
      result: {
        sessionId: 'session-legacy-purpose',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'ok',
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 100,
      },
    });

    expect(html).toContain('“显示配置”');
    expect(html).toContain('refresh_rate_hz');
    expect(html).toContain('vsync_period_ns');
    expect(html).not.toContain('提供本阶段判断所需的结构化数据');
  });

  test('renders mermaid diagrams with stronger visual defaults for causal chains', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-3',
      query: '分析因果链',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [],
      result: {
        sessionId: 'session-3',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: [
          '### 根因分析：因果链',
          '```mermaid',
          'graph TB',
          'A[输入] --> B[处理]',
          'B --> C[结果]',
          '```',
        ].join('\n'),
        confidence: 0.85,
        rounds: 1,
        totalDurationMs: 500,
      },
    });

    expect(html).toContain('class="mermaid-wrapper"');
    expect(html).toContain('function parseMermaidFlowSource(source)');
    expect(html).toContain("className = 'causal-map'");
    expect(html).toContain("textContent = '因果链流程图'");
    expect(html).toContain("textContent = '查看原始 Mermaid 图'");
    expect(html).toContain("querySelector: 'pre.mermaid[data-render-mode=\"mermaid\"]'");
    expect(html).toContain('src="/api/reports/assets/mermaid.min.js"');
    expect(html).toContain('smartperfetto-report-mermaid-v2');
    expect(html).not.toContain('cdn.jsdelivr.net');
  });

  test('renders case recommendations as signature matches with their evidence and gaps', () => {
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-case-rec',
      query: '分析滑动掉帧',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      dataEnvelopes: [],
      result: {
        sessionId: 'session-case-rec',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: 'shader compile 是主要根因。',
        conclusionContract: {
          schemaVersion: 'conclusion_contract_v1',
          mode: 'initial_report',
          conclusions: [],
          clusters: [],
          evidenceChain: [],
          caseRecommendations: [
            {
              caseId: 'scroll_shader_compile_pixel8_001',
              title: '首次滑动 RenderThread shader compile',
              scene: 'scrolling',
              primaryRootCause: 'shader_compile',
              matchStrength: 'strong',
              evidenceRefs: ['ev_shader_compile'],
              matchedSignatures: ['reason_code', 'render_slices'],
              learnedProvenance: {
                candidateId: 'cand-html-1',
                supportingEvidence: 3,
                contradictingEvidence: 0,
                supported: true,
              },
              recommendations: {
                app: [{
                  id: 'app.precompile_shader',
                  priority: 'P0',
                  action: '提前 warm-up / precompile shader，避免首次滑动同步编译。',
                  applies_when: 'RenderThread 出现 shader/makePipeline 编译且与掉帧窗口重叠',
                  risks: '预热会增加启动或首屏内存/CPU，需要选择低影响窗口',
                }],
                oem: [{
                  id: 'oem.gpu_cpu_boost',
                  priority: 'P1',
                  action: '检查 GPU/CPU 频率响应和 RenderThread 调度优先级。',
                  applies_when: 'shader 编译不可完全消除，且同帧存在低频或调度延迟证据',
                  risks: '频率策略会影响功耗，需要按场景白名单或短时 boost',
                }],
              },
            },
            {
              case_id: 'scroll_scheduler_freq_mixed_001',
              title: '滑动线程调度与频率响应混合问题',
              scene: 'scrolling',
              primary_root_cause: 'sched_delay_in_slice',
              match_strength: 'partial',
              evidence_gap: '缺少 CPU 频率 ramp 与掉帧窗口重叠证据。',
              // A hit from before evidence references were fixed: its signature names were copied in.
              evidenceRefs: ['reason_code'],
              matchedSignatures: ['reason_code'],
              recommendations: {
                app: [{
                  id: 'app.reduce_ui_work',
                  priority: 'P1',
                  action: '减少 UI 线程同步工作。',
                  applies_when: 'UI 线程已经存在 workload_heavy 或 sched_delay 证据',
                  risks: '拆分任务可能改变交互时序，需要 A/B 验证',
                }],
                oem: [],
              },
            },
          ],
          uncertainties: [],
          nextSteps: [],
        },
        confidence: 0.8,
        rounds: 1,
        totalDurationMs: 1000,
      },
    });

    expect(html).toContain('人工案例签名匹配');
    expect(html).toContain('不是经过验证的结论');
    expect(html).toContain('case_id');
    expect(html).toContain('scroll_shader_compile_pixel8_001');
    expect(html).toContain('学习案例');
    expect(html).toContain('3 次正向反馈');
    expect(html).toContain('strong：必需签名全部满足，且有支持签名匹配');
    expect(html).not.toContain('可作为直接建议');
    expect(html).toContain('证据: <code>ev_shader_compile</code>');
    expect(html).toContain('匹配签名: <code>reason_code</code>, <code>render_slices</code>');
    expect(html).toContain('App 侧建议');
    expect(html).toContain('OEM/厂商侧建议');
    expect(html).toContain('applies_when');
    expect(html).toContain('RenderThread 出现 shader/makePipeline 编译且与掉帧窗口重叠');
    expect(html).toContain('risks');
    expect(html).toContain('预热会增加启动或首屏内存/CPU');
    expect(html).toContain('scroll_scheduler_freq_mixed_001');
    expect(html).toContain('partial：必需签名全部满足，没有支持签名匹配');
    expect(html).toContain('evidence_gap');
    expect(html).toContain('缺少 CPU 频率 ramp 与掉帧窗口重叠证据。');
    // A signature name is shown as a match, never as evidence.
    expect(html).not.toContain('证据: <code>reason_code</code>');
  });

  test('renders agent-driven report shell in English when configured', () => {
    process.env.SMARTPERFETTO_OUTPUT_LANGUAGE = 'en';
    const generator = new HTMLReportGenerator();
    const html = generator.generateAgentDrivenHTML({
      traceId: 'trace-en',
      query: 'Why is startup slow?',
      timestamp: Date.now(),
      hypotheses: [],
      dialogue: [],
      conversationTimeline: [{
        eventId: 'evt-en-1',
        ordinal: 1,
        phase: 'progress',
        role: 'system',
        text: 'Starting analysis',
        timestamp: Date.now(),
      }],
      dataEnvelopes: [],
      result: {
        sessionId: 'session-en',
        success: true,
        findings: [],
        hypotheses: [],
        conclusion: [
          '### Causal chain',
          '```mermaid',
          'graph TB',
          'A[Input] --> B[Processing]',
          'B --> C[Result]',
          '```',
        ].join('\n'),
        confidence: 0.85,
        rounds: 1,
        totalDurationMs: 500,
      },
    });

    expect(html).toContain('<html lang="en">');
    expect(html).toContain('SmartPerfetto Agent-Driven Analysis Report');
    expect(html).toContain('Execution Overview');
    expect(html).toContain('User Question');
    expect(html).toContain('Conversation Timeline');
    expect(html).toContain('Analysis Conclusion');
    expect(html).toContain('Causal Chain Flow');
    expect(html).toContain('View original Mermaid diagram');
    expect(html).not.toContain('SmartPerfetto Agent-Driven 分析报告');
    expect(html).not.toContain('用户问题');
    expect(html).not.toContain('对话时间线');
    expect(html).not.toContain('查看原始 Mermaid 图');
  });
});


describe('complete HTML report presentation', () => {
  const envelope = (data: unknown, format = 'table', meta: Record<string, unknown> = {}): DataEnvelope => ({
    meta: {type: 'sql_result', version: '2.0', source: 'execute_sql', timestamp: 1, ...meta},
    display: {layer: 'overview', format, title: 'Captured observations'}, data,
  } as DataEnvelope);
  const report = (dataEnvelopes: DataEnvelope[], language: 'zh-CN' | 'en' = 'zh-CN') =>
    new HTMLReportGenerator().generateAgentDrivenHTML({
      traceId: 'trace-report', query: 'Explain observations', outputLanguage: language,
      timestamp: 1714600000000, hypotheses: [], dialogue: [], dataEnvelopes,
      result: {sessionId: 'report-session', success: true, findings: [], hypotheses: [],
        conclusion: 'Keep the canonical conclusion.', confidence: 0.8, rounds: 1, totalDurationMs: 10},
    });

  test('retains short runtime duration instead of rounding it to zero seconds', () => {
    expect(report([])).toContain('>10 ms</div>');
  });

  test.each(['summary', 'metric'])('renders %s observations with precise values, units and explicit severity', format => {
    const html = report([envelope({summary: {title: 'Observed metrics', content: '', metrics: [
      {label: 'thread_id', value: '00123', severity: 'info'},
      {label: 'duration', value: 6.944123456, unit: 'ms', severity: 'warning'},
      {label: '<img src=x onerror=alert(1)>', value: '<script>bad()</script>', unit: '|ms', severity: 'critical'},
    ]}}, format, {evidenceRefId: 'captured-metric-ref', sourceToolCallId: 'captured-tool'})], 'en');
    expect(html).toContain('class="report-metric-table"');
    expect(html).toContain('6.944123456ms');
    expect(html).toContain('00123');
    expect(html).toContain('Warning');
    expect(html).toContain('Critical');
    expect(html).toContain('&lt;script&gt;bad()&lt;/script&gt;|ms');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('🟢');
    expect(html).toContain('captured-metric-ref');
    expect(html).toContain('captured-tool');
    expect(html).not.toContain('No data');
  });

  test('retains envelopes that differ only in middle rows, even with the same evidence identity', () => {
    const first = Array.from({length: 12}, (_, i) => [i, i === 5 ? 'middle-a' : 'same']);
    const second = first.map(row => [...row]); second[5][1] = 'middle-b';
    for (const meta of [{}, {evidenceRefId: 'same-ref', sourceToolCallId: 'same-tool'}]) {
      const html = report([envelope({columns: ['id', 'value'], rows: first}, 'table', meta),
        envelope({columns: ['id', 'value'], rows: second}, 'table', meta)]);
      expect(html).toContain('middle-a'); expect(html).toContain('middle-b');
    }
  });

  test('retains long summary tails and all captured consumer evidence', () => {
    const shared = 'Prefix '.repeat(100);
    const html = report([
      envelope({summary: {title: 'First', content: shared + 'FIRST_TAIL'}}, 'summary'),
      envelope({summary: {title: 'Second', content: shared + 'SECOND_TAIL'}}, 'summary'),
      envelope({columns: ['value'], rows: [['scrolling evidence']]}, 'table', {skillId: 'scrolling_analysis', stepId: 'get_app_jank_frames'}),
      envelope({columns: ['value'], rows: [['CONSUMER_EVIDENCE']]}, 'table', {skillId: 'consumer_jank_detection', stepId: 'consumer_jank_summary'}),
    ]);
    expect(html).toContain('FIRST_TAIL'); expect(html).toContain('SECOND_TAIL');
    expect(html).toContain('CONSUMER_EVIDENCE');
  });

  test('deduplicates only a complete identical envelope', () => {
    const data = envelope({columns: ['value'], rows: [['identical']]});
    const html = report([data, JSON.parse(JSON.stringify(data))]);
    expect(html.match(/class="envelope-card"/g)).toHaveLength(1);
  });

  test('keeps varying metadata in rows and maps reordered metadata by column name', () => {
    const generator = new HTMLReportGenerator() as any;
    const data = envelope({columns: ['process_name', 'value'], rows: [['app-a', 1], ['app-b', 2]]});
    data.display.columns = [{name: 'value', type: 'number'}, {name: 'process_name', type: 'string', label: 'Process'}];
    data.display.metadataFields = ['process_name'];
    let html = generator.generateTableFromEnvelope(data, null);
    expect(html).toContain('app-a'); expect(html).toContain('app-b'); expect(html).toContain('<th>Process</th>');
    data.data.rows = [['app-a', 1], ['app-a', 2]];
    html = generator.generateTableFromEnvelope(data, null);
    expect(html).toContain('Process: <strong>app-a</strong>');
    expect(html).not.toContain('Process: <strong>1</strong>');
  });

  test('renders every legacy column and nested value, and allows primitive hidden rows to expand', () => {
    const generator = new HTMLReportGenerator() as any;
    const row = Object.fromEntries(Array.from({length: 14}, (_, i) => [`field_${i}`, i]));
    expect(generator.renderDataTable([row], [])).toContain('Field 13');
    expect(generator.renderDataTable(['first'], ['HIDDEN_PRIMITIVE'])).toContain('toggleTableRows');
    const nested = Object.fromEntries(Array.from({length: 14}, (_, i) => [`field_${i}`, Array.from({length: 9}, (_, j) => `value_${i}_${j}`)]));
    expect(generator.renderNestedObject(nested)).toContain('value_13_8');
    expect(generator.formatLayeredCellValue(nested, 'data')).toContain('value_13_8');
    expect(generator.renderDeepAnalysisCard({items: [{tail: 'ARRAY_OBJECT_TAIL'}]}, 0)).toContain('ARRAY_OBJECT_TAIL');
  });

  test('does not infer unit, percentage or health from legacy names and preserves numeric precision', () => {
    const generator = new HTMLReportGenerator() as any;
    expect(generator.formatLayeredCellValue(6.944123456, 'time_ms')).toBe('6.944123456');
    expect(generator.formatLayeredCellValue(0.25, 'failure_rate')).toBe('0.25');
    expect(generator.formatCellValue(6.944123456, 'value')).toBe('6.944123456');
    const html = generator.renderOverviewData({duration: 6.944123456, error_rate: 0.25, observed: false});
    expect(html).toContain('6.944123456'); expect(html).not.toContain('25.0%');
    expect(html).not.toContain('#10b981'); expect(html).not.toContain('❌');
  });

  test('respects authored time units and does not assume unknown units are seconds', () => {
    const generator = new HTMLReportGenerator() as any;
    expect(generator.formatCellValueFromDefinition(2.5, {name: 'value', type: 'duration', unit: 'ms'}, null)).toContain('2.5 ms');
    const unknown = generator.formatCellValueFromDefinition(5, {name: 'value', type: 'duration', format: 'duration_ms', unit: 'frames'}, null);
    expect(unknown).not.toContain('5000'); expect(unknown).toContain('5');
    expect(generator.formatCellValueFromDefinition(0.5, {name: 'value', type: 'percentage', format: 'percentage', unit: '%'}, null)).toContain('0.5%');
    expect(generator.formatCellValueFromDefinition(6.944123456, {name: 'value', type: 'number'}, null)).toBe('6.944123456');
  });

  test('retains chart data and timeline payloads instead of claiming there is no data', () => {
    const html = report([
      envelope({chart: {type: 'bar', data: [{label: 'CHART_OBSERVATION', value: 6.944123456}]}}, 'chart'),
      envelope({text: 'TIMELINE_OBSERVATION'}, 'timeline'),
    ]);
    expect(html).toContain('CHART_OBSERVATION'); expect(html).toContain('6.944123456');
    expect(html).toContain('TIMELINE_OBSERVATION'); expect(html).not.toContain('无数据');
  });

  test('escapes legacy identity, SQL, Skill headings and generates safe deep-section control ids', () => {
    const generator = new HTMLReportGenerator() as any;
    const payload = '<img src=x onerror="alert(1)">';
    const html = generator.generateHTML({sessionId: payload, traceId: payload, question: 'Question', answer: 'Answer',
      timestamp: 1, metrics: {totalDuration: 1, iterationsCount: 1, sqlQueriesCount: 1},
      collectedResults: [{sql: payload, timestamp: 1, result: {columns: [], rows: [], rowCount: 0, durationMs: 1}}],
      skillEngineResult: {skillName: payload, sections: {step: {title: payload, data: [{value: 1}]}}, diagnostics: []},
    });
    expect(html).not.toContain('<img src=x'); expect(html).toContain('&lt;img');
    const deep = generator.generateLayerContent({["session_'bad"]: {["frame_'bad"]: {display: {title: 'Frame'}, data: {diagnosis_summary: 'summary'}}}}, 'deep');
    expect(deep).not.toContain("toggleDeepSession('session_'bad')");
    expect(deep).not.toContain("id=\"session_'bad");
  });
  test('keeps raw timestamps, constant nested metadata, additional columns and complete conversation text', () => {
    const generator = new HTMLReportGenerator() as any;
    const shared = {nested: 'x'.repeat(200) + 'METADATA_TAIL'};
    expect(generator.generateTable(['event_ts', 'event_ts_rel', 'shared'], [
      {event_ts: 'ABSOLUTE_ANCHOR', event_ts_rel: 0, shared},
      {event_ts: 'ABSOLUTE_ANCHOR_2', event_ts_rel: 1, shared},
    ])).toContain('METADATA_TAIL');
    expect(generator.generateTable(['event_ts', 'event_ts_rel'], [{event_ts: 'ABSOLUTE_ANCHOR', event_ts_rel: 0}])).toContain('ABSOLUTE_ANCHOR');
    const data = envelope({columns: ['shown', 'internal', 'extra'], rows: [[1, 'HIDDEN_VALUE', 'UNCONFIGURED_VALUE']]});
    data.display.columns = [{name: 'shown', type: 'number'}, {name: 'internal', type: 'string', hidden: true}];
    const html = generator.generateTableFromEnvelope(data, null, 'en');
    expect(html).toContain('Additional captured columns');
    expect(html).toContain('HIDDEN_VALUE'); expect(html).toContain('UNCONFIGURED_VALUE');
    const timeline = generator.normalizeConversationTimeline([{ordinal: 1, text: 'x'.repeat(300) + 'TIMELINE_TAIL', phase: 'progress'}], [], 'en');
    expect(timeline[0].text).toContain('TIMELINE_TAIL');
  });

  test('does not round relative time or introduce binary percentage artifacts', () => {
    const generator = new HTMLReportGenerator() as any;
    expect(generator.formatCellValueFromDefinition('1234567890123456789',
      {name: 'event', type: 'timestamp', format: 'timestamp_relative', unit: 'ns'}, 1234567890000000000n)).toContain('0.123456789s');
    expect(generator.formatCellValueFromDefinition(0.29, {name: 'value', type: 'percentage', format: 'percentage', unit: 'ratio'}, null)).toBe('29%');
    expect(generator.formatCellValueFromDefinition(-0.00291, {name: 'value', type: 'percentage', format: 'percentage', unit: 'ratio'}, null)).toBe('-0.291%');
  });

  test('retains all case matches and unrepresented legacy frame/card fields', () => {
    const generator = new HTMLReportGenerator() as any;
    const html = generator.renderCaseRecommendationsSection({caseRecommendations: Array.from({length: 12}, (_, i) =>
      ({caseId: 'case_' + i, title: 'MATCH_' + i}))}, 'en');
    expect(html).toContain('MATCH_11'); expect(html).not.toContain('hits omitted');
    expect(generator.renderDeepAnalysisCard({title: 'Title', name: 'ADDITIONAL_NAME', id: 'ACTUAL_ID', type: 'category', severity: 'warning'}, 0)).toContain('ADDITIONAL_NAME');
    expect(generator.renderDeepAnalysisCard({title: 'Title', id: 'ACTUAL_ID'}, 0)).toContain('ACTUAL_ID');
    const frames = generator.renderDeepFrameAnalysis({full_analysis: {
      extra: 'FRAME_TAIL', cpu_freq_timeline: Array.from({length: 25}, (_, i) => ({cpu: i, freq_mhz: 100, relative_ms: i})),
    }});
    expect(frames).toContain('FRAME_TAIL'); expect(frames).toContain('C24'); expect(frames).not.toContain('还有 5 次变化');
  });

  test('malformed verification stays annotated without blocking the readable conclusion', () => {
    const data = claimDetailReport({claims: []});
    data.result.claimVerificationResult = {schemaVersion: 'claim_verifier@2', passed: true, claimResults: null} as any;
    const html = new HTMLReportGenerator().generateAgentDrivenHTML(data);
    expect(html).toContain('Keep the original conclusion.');
    expect(html).toContain('核验详情不可用');
  });

  test('retains structured legacy details and escapes empty-section titles', () => {
    const generator = new HTMLReportGenerator() as any;
    expect(generator.generateDetailContent({success: true, sections: {detail: {title: 'Detail', data: {text: 'STRUCTURED_DETAIL_TAIL'}}}})).toContain('STRUCTURED_DETAIL_TAIL');
    const payload = '<img src=x onerror="alert(1)">';
    const html = generator.generateDetailContent({success: true, sections: {empty: {title: payload, data: []}}});
    expect(html).not.toContain('<img'); expect(html).toContain('&lt;img');
    expect(generator.generateDetailContent({success: true, sections: {frame_diagnosis: {data: [{diagnosis: 'Finding', detail: 'DIAGNOSTIC_TAIL'}]}}})).toContain('DIAGNOSTIC_TAIL');
  });

  test('legacy frame observations retain zero counts and leave missing frequency unknown', () => {
    const generator = new HTMLReportGenerator() as any;
    const html = generator.renderDeepFrameAnalysis({full_analysis: {
      cpu_frequency: {big_avg_mhz: 1200}, main_thread_slices: [{name: 'zero-count', total_ms: 1, count: 0}],
    }});
    expect(html).not.toContain('>0 MHz');
    expect(html).toMatch(/zero-count<\/td>[\s\S]*?>0<\/td>/);
  });

});
