import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DisposableStore } from '#/_base/di/lifecycle';
import { createServices } from '#/_base/di/test';
import type { TestInstantiationService } from '#/_base/di/test';
import { UserCancellationError } from '#/_base/utils/abort';
import type { ResolvedToolExecutionHookContext } from '#/agent/toolExecutor/toolHooks';
import { IAgentPermissionModeService } from '#/agent/permissionMode/permissionMode';
import type {
  PermissionMode,
  PermissionPolicyResult,
} from '#/agent/permissionPolicy/types';
import {
  IAgentPermissionRulesService,
  type PermissionApprovalResultRecord,
} from '#/agent/permissionRules/permissionRules';
import { IAgentScopeContext, makeAgentScopeContext } from '#/agent/scopeContext/scopeContext';
import { IAgentToolApprovalService } from '#/agent/toolApproval/toolApproval';
import {
  AgentToolApprovalService,
  PermissionApprovalRequested,
  PermissionApprovalResolved,
} from '#/agent/toolApproval/toolApprovalService';
import { IEventBus } from '#/app/event/eventBus';
import { EventBusService } from '#/app/event/eventBusService';
import type { Event2 } from '#/app/event/event2';
import { OrderedHookSlot } from '#/hooks';
import type { ToolCall } from '#/kosong/contract/message';
import {
  ISessionApprovalService,
  type ApprovalRequest,
  type ApprovalResponse,
} from '#/session/approval/approval';
import { ISessionContext, makeSessionContext } from '#/session/sessionContext/sessionContext';
import { IEventDispatcher } from '#/state/eventDispatcher';
import type { ToolInputDisplay } from '#/tool/toolInputDisplay';

import { stubPermissionModeService } from '../permissionMode/stubs';

const RETRY_GUIDANCE =
  "Try a different approach — don't retry the same call, don't attempt to bypass the restriction.";

interface ContextOptions {
  readonly display?: ToolInputDisplay;
  readonly description?: string;
  readonly approvalRule?: string;
  readonly traceId?: string;
  readonly signal?: AbortSignal;
}

function makeContext(
  toolName: string,
  args: Record<string, unknown> = {},
  options: ContextOptions = {},
): ResolvedToolExecutionHookContext {
  const toolCall: ToolCall = {
    type: 'function',
    id: `call-${toolName}`,
    name: toolName,
    arguments: JSON.stringify(args),
  };
  return {
    turnId: 1,
    signal: options.signal ?? new AbortController().signal,
    trace: options.traceId === undefined ? undefined : { traceId: options.traceId },
    toolCall,
    toolCalls: [toolCall],
    args,
    execution: {
      description: options.description ?? `Approve ${toolName}`,
      display: options.display,
      approvalRule: options.approvalRule ?? toolName,
      execute: () => Promise.resolve({ output: '' }),
    },
  };
}

function ask(
  overrides: Partial<Extract<PermissionPolicyResult, { kind: 'ask' }>> = {},
): Extract<PermissionPolicyResult, { kind: 'ask' }> {
  return { kind: 'ask', ...overrides };
}

describe('AgentToolApprovalService', () => {
  let disposables: DisposableStore;
  let ix: TestInstantiationService;
  let mode: PermissionMode;
  let recorded: PermissionApprovalResultRecord[];
  let eventBus: IEventBus;

  beforeEach(() => {
    disposables = new DisposableStore();
    eventBus = disposables.add(new EventBusService());
    mode = 'manual';
    recorded = [];
    ix = createServices(disposables, {
      additionalServices: (reg) => {
        reg.defineInstance(
          IAgentScopeContext,
          makeAgentScopeContext({ agentId: 'main', agentScope: 'main' }),
        );
        reg.defineInstance(IAgentPermissionModeService, stubPermissionModeService(() => mode));
        reg.defineInstance(IAgentPermissionRulesService, {
          _serviceBrand: undefined,
          rules: [],
          sessionApprovalRulePatterns: [],
          addRules: () => {},
          recordApprovalResult: (record) => {
            recorded.push(record);
          },
        });
        reg.defineInstance(ISessionContext, makeSessionContext({
          sessionId: 'test-session',
          workspaceId: 'test-workspace',
          sessionDir: '/tmp/test-session',
          sessionScope: 'sessions/test-workspace/test-session',
          metaScope: 'sessions/test-workspace/test-session/session-meta',
          cwd: '/tmp/test-session',
        }));        reg.defineInstance(IEventBus, eventBus);
        const dispatcher: IEventDispatcher = {
          _serviceBrand: undefined,
          hooks: { onDidRestore: new OrderedHookSlot() },
          dispatch: async (event: Event2) => {
            eventBus.publish(event, ix.get(IAgentScopeContext).agentContext);
          },
        } as unknown as IEventDispatcher;
        reg.defineInstance(IEventDispatcher, dispatcher);
        reg.define(IAgentToolApprovalService, AgentToolApprovalService);
      },
      strict: true,
    });
    (eventBus as EventBusService).activateAgent(ix.get(IAgentScopeContext).agentContext);
  });
  afterEach(() => {
    disposables.dispose();
  });

  function make(): IAgentToolApprovalService {
    return ix.get(IAgentToolApprovalService);
  }

  function useBroker(
    request: (approval: ApprovalRequest) => Promise<ApprovalResponse>,
  ): ReturnType<typeof vi.fn<(approval: ApprovalRequest) => Promise<ApprovalResponse>>> {
    const requestSpy = vi.fn(request);
    ix.set(ISessionApprovalService, {
      _serviceBrand: undefined,
      request: requestSpy,
      enqueue: (approval) => ({ ...approval, id: approval.id ?? 'approval-1' }),
      decide: () => {},
      listPending: () => [],
    });
    return requestSpy;
  }

  function subscribeApprovalEvents(): {
    readonly requested: ReturnType<typeof vi.fn>;
    readonly resolved: ReturnType<typeof vi.fn>;
  } {
    const requested = vi.fn();
    const resolved = vi.fn();
    disposables.add(eventBus.subscribe(PermissionApprovalRequested, requested));
    disposables.add(eventBus.subscribe(PermissionApprovalResolved, resolved));
    return { requested, resolved };
  }

  function useSubagentScope(): void {
    ix.set(
      IAgentScopeContext,
      makeAgentScopeContext({ agentId: 'sub-1', agentScope: 'sub-1' }),
    );
    (eventBus as EventBusService).activateAgent(ix.get(IAgentScopeContext).agentContext);
  }

  describe('resolvePermissionResolution', () => {
    it('maps an approve without metadata to undefined', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution({ kind: 'approve' }, makeContext('Bash'), 'p'),
      ).resolves.toBeUndefined();
    });

    it('passes executionMetadata through on approve', async () => {
      const executionMetadata = { marker: true };
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          { kind: 'approve', executionMetadata },
          makeContext('Bash'),
          'p',
        ),
      ).resolves.toEqual({ executionMetadata });
    });

    it('maps a deny to a block with the policy message', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          { kind: 'deny', message: 'nope' },
          makeContext('Bash'),
          'p',
        ),
      ).resolves.toEqual({ veto: { output: 'nope', isError: true } });
    });

    it('uses a default reason when a deny has no message', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution({ kind: 'deny' }, makeContext('Bash'), 'p'),
      ).resolves.toEqual({
        veto: { output: 'Tool "Bash" was denied by permission policy.', isError: true },
      });
    });

    it('appends worker guidance to deny messages for subagents', async () => {
      useSubagentScope();
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          { kind: 'deny', message: 'nope' },
          makeContext('Bash'),
          'p',
        ),
      ).resolves.toEqual({
        veto: { output: `nope ${RETRY_GUIDANCE}`, isError: true },
      });
    });

    it('strips the kind marker from result resolutions', async () => {
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(
          {
            kind: 'result',
            result: { output: 'Plan review handled.' },
          },
          makeContext('ExitPlanMode'),
          'p',
        ),
      ).resolves.toEqual({
        veto: { output: 'Plan review handled.' },
      });
    });

    it('runs the ask round-trip for ask resolutions', async () => {
      useBroker(async () => ({ decision: 'approved' }));
      const svc = make();
      await expect(
        svc.resolvePermissionResolution(ask(), makeContext('Bash'), 'p'),
      ).resolves.toBeUndefined();
    });
  });

  describe('requestToolApproval', () => {

    it('publishes approval events around the broker round-trip', async () => {
      const events = subscribeApprovalEvents();
      const request = useBroker(async () => ({
        decision: 'approved',
        selectedLabel: 'Approve once',
      }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash', { command: 'printf first' }), ask(), 'fallback-ask'),
      ).resolves.toBeUndefined();

      expect(request).toHaveBeenCalledTimes(1);
      expect(events.requested).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'permission.approval.requested',
          id: expect.stringMatching(/^approval_/),
          sessionId: 'test-session',
          agentId: 'main',
          turnId: 1,
          toolCallId: 'call-Bash',
          toolName: 'Bash',
          action: 'Approve Bash',
          toolInput: { command: 'printf first' },
          display: {
            kind: 'generic',
            summary: 'Approve Bash',
            detail: { command: 'printf first' },
          },
        }),
      );
      expect(events.resolved).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'permission.approval.resolved',
          id: expect.stringMatching(/^approval_/),
          sessionId: 'test-session',
          agentId: 'main',
          turnId: 1,
          toolCallId: 'call-Bash',
          toolName: 'Bash',
          action: 'Approve Bash',
          toolInput: { command: 'printf first' },
          display: {
            kind: 'generic',
            summary: 'Approve Bash',
            detail: { command: 'printf first' },
          },
          decision: 'approved',
          selectedLabel: 'Approve once',
        }),
      );
    });

    it('uses the execution description and display when provided', async () => {
      const request = useBroker(async () => ({ decision: 'approved' }));
      const svc = make();
      const display: ToolInputDisplay = { kind: 'command', command: 'rm -rf build' };

      await svc.requestToolApproval(
        makeContext(
          'Bash',
          { command: 'rm -rf build' },
          { description: 'clean build output', display },
        ),
        ask(),
        'fallback-ask',
      );

      expect(request).toHaveBeenCalledWith({
        id: expect.stringMatching(/^approval_/),
        sessionId: 'test-session',
        agentId: 'main',
        turnId: 1,
        toolCallId: 'call-Bash',
        toolName: 'Bash',
        action: 'clean build output',
        display,
      });
    });

    it('mints one interaction id shared by the broker request and the events', async () => {
      const events = subscribeApprovalEvents();
      const request = useBroker(async () => ({ decision: 'approved' }));
      const svc = make();

      await svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask');

      const brokerId = request.mock.calls[0]![0].id;
      expect(brokerId).toMatch(/^approval_/);
      expect(events.requested.mock.calls[0]![0]).toMatchObject({ id: brokerId });
      expect(events.resolved.mock.calls[0]![0]).toMatchObject({ id: brokerId });
    });



    it('maps a rejected response to a block', async () => {
      useBroker(async () => ({ decision: 'rejected' }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask'),
      ).resolves.toEqual({
        veto: {
          output: 'Tool "Bash" was not run because the user rejected the approval request.',
          isError: true,
        },
      });
    });

    it('appends worker guidance to rejection messages for subagents', async () => {
      useSubagentScope();
      useBroker(async () => ({ decision: 'rejected', feedback: 'too broad' }));
      const svc = make();

      await expect(
        svc.requestToolApproval(makeContext('Bash'), ask(), 'fallback-ask'),
      ).resolves.toEqual({
        veto: {
          output:
            'Tool "Bash" was not run because the user rejected the approval request.' +
            ` Reason: too broad ${RETRY_GUIDANCE}`,
          isError: true,
        },
      });
    });


    it.each([
      ['rejected', { decision: 'rejected' }, 'rejected', false],
      ['cancelled', { decision: 'cancelled' }, 'cancelled', false],
      [
        'revise feedback',
        { decision: 'rejected', selectedLabel: 'Revise', feedback: 'Add verification.' },
        'rejected',
        true,
      ],
    ] as const)(
      'handles ask continuation for %s',
      async (_name, response, expectedResult, expectedHasFeedback) => {
        useBroker(async () => response);
        const svc = make();
        const display: ToolInputDisplay = {
          kind: 'plan_review',
          plan: '# Plan',
          path: '/tmp/kimi-plan.md',
        };

        await expect(
          svc.requestToolApproval(
            makeContext('ExitPlanMode', {}, { display }),
            ask({
              resolveApproval: () => ({
                kind: 'result',
                result: { output: 'Plan review handled.' },
              }),
            }),
            'exit-plan-mode-review-ask',
          ),
        ).resolves.toEqual({
          veto: { output: 'Plan review handled.' },
        });
      },
    );


    it('folds resolveError continuations into the result instead of rethrowing', async () => {
      useBroker(async () => {
        throw new Error('approval transport closed');
      });
      const svc = make();

      await expect(
        svc.requestToolApproval(
          makeContext('ExitPlanMode'),
          ask({ resolveError: () => ({ kind: 'deny', message: 'review unavailable' }) }),
          'exit-plan-mode-review-ask',
        ),
      ).resolves.toEqual({
        veto: { output: 'review unavailable', isError: true },
      });
    });


  });

  describe('message formatting', () => {
    it('keeps deny messages plain for the main agent', () => {
      const svc = make();
      expect(svc.formatDenyMessage('nope')).toBe('nope');
    });

    it('appends worker guidance to deny messages for subagents', () => {
      useSubagentScope();
      const svc = make();
      expect(svc.formatDenyMessage('nope')).toBe(`nope ${RETRY_GUIDANCE}`);
    });

    it('includes feedback in rejection messages', () => {
      const svc = make();
      expect(
        svc.formatApprovalRejectionMessage('Bash', {
          decision: 'rejected',
          feedback: 'too broad',
        }),
      ).toBe(
        'Tool "Bash" was not run because the user rejected the approval request. Reason: too broad',
      );
    });

    it('uses the cancelled prefix for cancellations', () => {
      const svc = make();
      expect(svc.formatApprovalRejectionMessage('Bash', { decision: 'cancelled' })).toBe(
        'Tool "Bash" was not run because the approval request was cancelled.',
      );
    });
  });
});
