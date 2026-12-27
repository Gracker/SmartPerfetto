// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Gracker (Chris)

import {expect, it} from '@jest/globals';
import {createSkillEvaluator, describeWithTrace, getTestTracePath} from './runner';

describeWithTrace('Android memory cgroup evidence', 'memory-gc-pressure', () => {
  it('clips values independently and keeps unlimited, event and byte samples distinct', async () => {
    const evaluator = createSkillEvaluator('android_memcg_intervals');
    try {
      await evaluator.loadTrace(getTestTracePath('memory-gc-pressure'));
      const target = {process_name: 'com.smartperfetto.fixture'};
      const result = await evaluator.executeSkill(target);
      expect(result.success).toBe(true);
      expect(evaluator.extractStepResult(result, 'memcg_capability').data).toEqual([{status: 'available'}]);
      const rows = evaluator.extractStepResult(result, 'memory_intervals').data;
      expect(rows).toHaveLength(6);
      expect(rows.every(row => row.level === 'process' && row.process_name === target.process_name)).toBe(true);
      expect(rows).toEqual(expect.arrayContaining([
        expect.objectContaining({counter_key: 'high', is_unlimited: 1, value: null, dur_ns: 100000000}),
        expect.objectContaining({counter_key: 'high', is_unlimited: 0, value: 140000000, unit: 'bytes'}),
        expect.objectContaining({counter_key: 'events.local.high', value: 3, unit: 'count'}),
      ]));
      const start = BigInt(rows[0].start_ts);
      const clipped = await evaluator.executeStep('memory_intervals', {
        ...target,
        start_ts: (start + 90000000n).toString(),
        end_ts: (start + 100000000n).toString(),
      });
      expect(clipped.success).toBe(true);
      expect(clipped.data).toHaveLength(3);
      expect(clipped.data.every(row => row.dur_ns === 10000000)).toBe(true);
    } finally {
      await evaluator.cleanup();
    }
  }, 60000);
});

describeWithTrace('GPU execution metadata', 'gpu-workload', () => {
  it('joins only executed nodes and preserves launch identity across missing metadata', async () => {
    const evaluator = createSkillEvaluator('gpu_compute_kernel_analysis');
    try {
      await evaluator.loadTrace(getTestTracePath('gpu-workload'));
      const result = await evaluator.executeSkill();
      expect(result.success).toBe(true);
      const launches = evaluator.extractStepResult(result, 'kernel_summary').data;
      const metadata = evaluator.extractStepResult(result, 'execution_metadata').data;
      expect(launches).toHaveLength(2);
      expect(metadata).toEqual([expect.objectContaining({
        launch_id: 2,
        upid: expect.any(Number),
        logical_queue_id: '4294967303',
        graph_name: 'FixtureGraph',
        node_name: 'SyntheticComputeKernelB',
        incoming_edges: 1,
      })]);
      expect(launches.find(row => row.launch_id === metadata[0].launch_id).kernel)
        .toContain(metadata[0].node_name);
    } finally {
      await evaluator.cleanup();
    }
  }, 60000);
});
