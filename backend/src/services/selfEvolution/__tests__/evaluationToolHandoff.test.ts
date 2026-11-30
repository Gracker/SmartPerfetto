// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2024-2026 Gracker (Chris)
// This file is part of SmartPerfetto. See LICENSE for details.

import {createPiAgentCoreToolFromSharedSpec} from '../../../agentRuntime/engines/pi/piAgentCoreRuntime';
import {createClaudeSdkToolFromSharedSpec} from '../../../agentRuntime/engines/claude/claudeSdkTools';
import {createOpenAIToolsFromMcpDefinitions} from '../../../agentRuntime/engines/openai/openAiToolAdapter';
import {RunContext} from '@openai/agents';
import {McpToolRegistry} from '../../../agentv3/mcpToolRegistry';
import type {SharedToolSpec, RuntimeToolResult} from '../../../agentRuntime/runtimeToolSpec';
import {MODEL_ROW_PAGE_MAX_BYTES} from '../../../agentRuntime/runtimeLimits';
import {canonicalContentHash} from '../canonicalJson';
import {
  assertEvaluationExposureMatchesContract, bindEvaluationToolText, commitEvaluationExposureSince, createEvaluationRoleInjectionContract,
  discardPendingEvaluationExposures, evaluationExposureCursor, registerEvaluationInjection,
  sealEvaluationExposureReceipt, withEvaluationInjectionContext, withEvaluationToolHandoff,
} from '../evaluationInjectionContext';

const contract = () => createEvaluationRoleInjectionContract({role: 'baseline', mode: 'on',
  selected: {patterns: [], skillNotes: [], cases: [], knowledgeDocs: [], phaseHints: []},
  reservedTreatmentNamespace: [], expectedMaterializedRefs: [], expectedObservedRefs: [], forbiddenObservedRefs: []});
const projection = {lesson: 'Read the current trace. "Quotes" and\nnewlines stay complete.'};
const text = JSON.stringify(projection);
const result = (content: string): RuntimeToolResult => ({content: [{type: 'text', text: content}]});
const spec = (handler: SharedToolSpec['handler']): SharedToolSpec => ({name: 'recall_fixture',
  exposure: 'public', description: 'Read a fixture', inputSchema: {}, handler});
const register = (id = 'memory', binding: string = text) => registerEvaluationInjection({category: 'patterns', id,
  contentHash: canonicalContentHash(id), projectionHash: canonicalContentHash(binding), placement: 'mcp:recall_fixture', toolText: binding});
const pi = (handler: SharedToolSpec['handler']) => createPiAgentCoreToolFromSharedSpec(spec(handler),
  {allowedToolNames: new Set(['recall_fixture'])});

describe('evaluation tool handoff', () => {
  it('records only the final Pi text and preserves stable memory identity/projection hashes', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      const tool = pi(async () => {register(); return result(JSON.stringify({hits: [projection]}));});
      const output = await tool.execute('call', {});
      expect(JSON.stringify(output.content)).toContain('Read the current trace');
      expect(sealEvaluationExposureReceipt().observed).toEqual([expect.objectContaining({id: 'memory',
        contentHash: canonicalContentHash('memory'), projectionHash: canonicalContentHash(text), guarantee: 'sdk_handoff_observed'})]);
    });
  });

  it('discards a successful handler result replaced by the Pi abort branch', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      const controller = new AbortController();
      const tool = pi(async () => {register(); controller.abort(); return result(text);});
      const output = await tool.execute('cancelled-call', {}, controller.signal);
      expect(output.isError).toBe(true);
      expect(JSON.stringify(output)).not.toContain(projection.lesson);
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [], pendingDiscarded: 1});
    });
  });

  it('preserves bounded Pi output but refuses complete exposure proof when details alone retain memory', async () => {
    const selected = contract();
    await withEvaluationInjectionContext({contract: selected}, async () => {
      const tool = pi(async () => {register(); return result(JSON.stringify({padding: 'x'.repeat(MODEL_ROW_PAGE_MAX_BYTES * 2), hit: projection}));});
      const output = await tool.execute('large-call', {});
      expect(JSON.parse(output.content[0].text).truncated).toBe(true);
      expect(JSON.stringify(output.details)).toContain('Read the current trace');
      const receipt = sealEvaluationExposureReceipt();
      expect(receipt).toMatchObject({observed: [], pendingDiscarded: 0, incompleteProjectionCount: 1});
      expect(() => assertEvaluationExposureMatchesContract({contract: selected, receipt})).toThrow('evaluation_exposure_projection_incomplete');
    });
  });

  it('permits unrelated payload truncation when the complete memory remains visible', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      const tool = pi(async () => {register(); return result(JSON.stringify({hit: projection, padding: 'x'.repeat(MODEL_ROW_PAGE_MAX_BYTES * 2)}));});
      const output = await tool.execute('large-tail', {});
      expect(JSON.parse(output.content[0].text).truncated).toBe(true);
      expect(sealEvaluationExposureReceipt().observed).toHaveLength(1);
    });
  });

  it('does not commit a concurrent call that later fails', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      let release!: () => void;
      let secondRegistered!: () => void;
      const registered = new Promise<void>(resolve => {secondRegistered = resolve;});
      const held = new Promise<void>(resolve => {release = resolve;});
      const first = pi(async () => {register('first'); await registered; return result(text);});
      const second = pi(async () => {register('second'); secondRegistered(); await held; throw new Error('fixture failure');});
      const firstCall = first.execute('first', {});
      const secondCall = second.execute('second', {}).catch(error => error);
      await firstCall;
      // The model/prompt hook must not flush the still-running tool's staging area.
      commitEvaluationExposureSince(0, 'sdk_handoff_observed');
      release();
      expect(await secondCall).toBeInstanceOf(Error);
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [expect.objectContaining({id: 'first'})], pendingDiscarded: 1});
    });
  });

  it('keeps swallowed sub-injection failures local to their tool call', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      let release!: () => void;
      const held = new Promise<void>(resolve => {release = resolve;});
      let entered!: () => void;
      const entry = new Promise<void>(resolve => {entered = resolve;});
      const firstCall = withEvaluationToolHandoff(async handoff => {
        const cursor = evaluationExposureCursor(); register('discarded'); entered(); await held;
        discardPendingEvaluationExposures(cursor); handoff.commit('No attached note');
      });
      await entry;
      await withEvaluationToolHandoff(async handoff => {register('retained'); handoff.commit(text);});
      release(); await firstCall;
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [expect.objectContaining({id: 'retained'})], pendingDiscarded: 1});
    });
  });

  it('does not let the generic SDK hook commit a tool or accept unbound projections', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      await expect(withEvaluationToolHandoff(async () => {register(); commitEvaluationExposureSince(0, 'sdk_handoff_observed');}))
        .rejects.toThrow('evaluation_tool_exposure_requires_adapter_handoff');
      await expect(withEvaluationToolHandoff(async handoff => {
        registerEvaluationInjection({category: 'cases', id: 'unbound', contentHash: canonicalContentHash('unbound'), placement: 'mcp:case'});
        handoff.commit('text');
      })).rejects.toThrow('evaluation_tool_projection_unbound');
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [], pendingDiscarded: 2});
    });
  });

  it('keeps an unbound in-flight tool out of a concurrent prompt handoff', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      let release!: () => void;
      let entered!: () => void;
      const held = new Promise<void>(resolve => {release = resolve;});
      const ready = new Promise<void>(resolve => {entered = resolve;});
      const pending = withEvaluationToolHandoff(async handoff => {
        registerEvaluationInjection({category: 'cases', id: 'unbound-concurrent',
          contentHash: canonicalContentHash('unbound'), placement: 'mcp:case'});
        entered(); await held; handoff.commit('unbound');
      }).catch(error => error);
      await ready;
      commitEvaluationExposureSince(0, 'sdk_handoff_observed');
      release();
      expect(await pending).toHaveProperty('message', 'evaluation_tool_projection_unbound');
      const receipt = sealEvaluationExposureReceipt();
      expect(receipt).toMatchObject({observed: [], pendingDiscarded: 1});
      expect(receipt).not.toHaveProperty('incompleteProjectionCount');
    });
  });

  it('supports binding after issued reference ids and refuses registration after the final handoff', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      await withEvaluationToolHandoff(async handoff => {
        const decision = registerEvaluationInjection({category: 'cases', id: 'case', contentHash: canonicalContentHash('case'), placement: 'mcp:case'});
        bindEvaluationToolText(decision.pendingSequence, ['FIRST', 'SECOND']);
        handoff.commit(JSON.stringify({text: 'FIRST\nSECOND'}));
      });
      await expect(withEvaluationToolHandoff(async handoff => {handoff.commit('nothing'); register('late');}))
        .rejects.toThrow('evaluation_tool_registration_after_handoff');
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [expect.objectContaining({id: 'case'})], pendingDiscarded: 1});
    });
  });

  it('rechecks nested adapter projections instead of trusting an inner commit', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      await withEvaluationToolHandoff(async outer => {
        await withEvaluationToolHandoff(async inner => {register('nested'); inner.commit(text);});
        outer.commit('A replacement output without memory');
      });
      await withEvaluationToolHandoff(async () => {
        await withEvaluationToolHandoff(async inner => {register('cancelled-outer'); inner.commit(text);});
        // An outer cancellation replaces the inner result before SDK handoff.
      });
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [], pendingDiscarded: 1, incompleteProjectionCount: 1});
    });
  });

  it('keeps complete per-item observations when another item is omitted', async () => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      await withEvaluationToolHandoff(async handoff => {
        register('first', 'FIRST_COMPLETE'); register('second', 'SECOND_COMPLETE');
        handoff.commit('FIRST_COMPLETE and a partial SECOND');
      });
      expect(sealEvaluationExposureReceipt()).toMatchObject({observed: [expect.objectContaining({id: 'first'})],
        pendingDiscarded: 0, incompleteProjectionCount: 1});
    });
  });

  it.each(['claude', 'openai'] as const)('keeps the same final-text contract in the %s adapter', async adapter => {
    await withEvaluationInjectionContext({contract: contract()}, async () => {
      const shared = spec(async () => {register(adapter); return result(text);});
      if (adapter === 'claude') {
        const adapted = createClaudeSdkToolFromSharedSpec(shared);
        await adapted.handler({}, {});
      } else {
        const registry = new McpToolRegistry(); registry.registerShared(shared);
        const [adapted] = createOpenAIToolsFromMcpDefinitions(registry.list());
        if (adapted.type !== 'function') throw new Error('Expected function');
        await adapted.invoke(new RunContext({}), '{}', {toolCall: {type: 'function_call', name: adapted.name, callId: 'call', arguments: '{}'}});
      }
      expect(sealEvaluationExposureReceipt().observed).toEqual([expect.objectContaining({id: adapter, guarantee: 'sdk_handoff_observed'})]);
    });
  });

  it('preserves ordinary production adapter behavior outside evaluation', async () => {
    const tool = pi(async () => {register(); return result(JSON.stringify({padding: 'x'.repeat(MODEL_ROW_PAGE_MAX_BYTES * 2), hit: projection}));});
    expect(JSON.parse((await tool.execute('production', {})).content[0].text).truncated).toBe(true);
  });
});
