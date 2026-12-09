import type { ModelCapability } from '#/kosong/contract/capability';
import type { ModelRequester } from '#/kosong/model/modelRequester';

import { toDisposable, type IDisposable } from '#/_base/di/lifecycle';
import type { WorkspaceConfig } from '#/tool/path-access';
import type { IAgentRuntimeService } from '#/agent/runtimeBinding/agentRuntime';
import type { IAgentToolRegistryService } from '#/agent/toolRegistry/toolRegistry';
import { ReadMediaFileTool } from '#/agent/tools/read-media-file/readMediaFileTool';
import type { VideoUploader } from '#/agent/tools/read-media-file/read-media-file';

export interface RegisterMediaToolsDeps {
  readonly runtime: IAgentRuntimeService;
  readonly workspace: WorkspaceConfig;
  readonly capabilities: ModelCapability;
  readonly videoUploader?: VideoUploader;
  readonly inlineVideoSupported?: boolean;
}

export function registerMediaTools(
  toolRegistry: IAgentToolRegistryService,
  deps: RegisterMediaToolsDeps,
): IDisposable {
  if (
    !deps.runtime.isAvailable(['fs']) ||
    (!deps.capabilities.image_in && !deps.capabilities.video_in)
  ) {
    return toDisposable(() => {});
  }
  return toolRegistry.register(
    new ReadMediaFileTool(
      deps.runtime,
      deps.workspace,
      deps.capabilities,
      deps.videoUploader,
      deps.inlineVideoSupported,
    ),
  );
}

export function createVideoUploader(
  requester: Pick<ModelRequester, 'uploadVideo'> | undefined,
): VideoUploader | undefined {
  const uploadVideo = requester?.uploadVideo;
  if (uploadVideo === undefined) return undefined;
  const bound = uploadVideo.bind(requester);
  return (input, options) => bound(input, options);
}
