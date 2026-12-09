import { afterEach, describe, expect, it } from 'vitest';

import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';

import { createTestAgent, type TestAgentContext } from '../../harness';

describe('setModeAndBroadcast', () => {
  let ctx: TestAgentContext;

  afterEach(async () => {
    try {
      await ctx.expectResumeMatches();
    } finally {
      await ctx.dispose();
    }
  });

  it('applies the mode to the agent', async () => {
    ctx = createTestAgent();

    await ctx.rpc.setPermission({ mode: 'auto' });

    expect(ctx.get(IAgentPermissionModeService).mode).toBe('auto');
  });

  it('applies yolo and then manual mode', async () => {
    ctx = createTestAgent();

    await ctx.rpc.setPermission({ mode: 'yolo' });
    await ctx.rpc.setPermission({ mode: 'manual' });

    expect(ctx.get(IAgentPermissionModeService).mode).toBe('manual');
  });
});
