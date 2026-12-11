// SPDX-License-Identifier: GPL-3.0-or-later
import type {
  AgentActivity,
  AgentConfirmCancelEvent,
  AgentConfirmRequest,
  AgentDoneEvent,
  AgentMode,
  AiStatus,
  ChatDeltaEvent,
  ChatDoneEvent,
  ChatErrorEvent,
  ModelChoice
} from './ai'
import type {
  BuildRequest,
  BuildResult,
  FsEntry,
  Problem,
  ProjectConfig,
  ToolchainStatus,
  UpdateStatus,
  ViceStartOptions
} from './types'
import type { AppSettings } from './appSettings'

/**
 * Result of `sid:preview`. This is a discriminated union rather than an
 * optional-field bag: success always carries the PRG it started (so callers do
 * not need a non-null assertion), and failure always carries an actionable
 * message. Build failures may include the compiler diagnostics in both cases.
 */
export type SidPreviewResult =
  | { ok: true; prgPath: string; problems?: Problem[] }
  | { ok: false; error: string; problems?: Problem[] }

/** One directory entry on a Commodore disk image. */
export interface DiskFile {
  name: string
  type: string
  blocks?: number
}

export type DiskFormat = 'd64' | 'd81'

export interface DiskCreateRequest {
  imagePath: string
  format: DiskFormat
  name: string
  id?: string
  overwrite?: boolean
}

export interface DiskAddRequest {
  imagePath: string
  prgPath: string
  name?: string
}

export interface DiskListRequest {
  imagePath: string
}

export interface DiskExtractRequest {
  imagePath: string
  name: string
  outPath: string
}

export interface DiskExistsRequest {
  imagePath: string
}

export interface DiskResult {
  ok: boolean
  error?: string
}

export interface DiskExistsResult extends DiskResult {
  exists?: boolean
}

export interface DiskListResult extends DiskResult {
  files?: DiskFile[]
}

/** Result of `app:open-notices`; failures carry actionable text for the dialog. */
export interface OpenNoticesResult {
  ok: boolean
  error?: string
}

// Channel constants — single source of truth for IPC channel names.
export const IPC = {
  appGetSettings: 'app:get-settings',
  appSetSettings: 'app:set-settings',
  appCreateSampleProject: 'app:create-sample-project',
  appVersion: 'app:version',
  appOpenNotices: 'app:open-notices',
  projectClose: 'project:close',
  projectCreate: 'project:create',
  projectOpen: 'project:open',
  projectRecent: 'project:recent',
  dialogPickDir: 'dialog:pick-dir',
  fsList: 'fs:list',
  fsRead: 'fs:read',
  fsWrite: 'fs:write',
  fsWriteBytes: 'fs:write-bytes',
  fsStat: 'fs:stat',
  creativePreview: 'creative:preview',
  sidPreview: 'sid:preview',
  sidStop: 'sid:stop',
  diskCreate: 'disk:create',
  diskAdd: 'disk:add',
  diskList: 'disk:list',
  diskExtract: 'disk:extract',
  diskExists: 'disk:exists',
  buildRun: 'build:run',
  buildRunStart: 'build:run-start',
  buildRunDebug: 'build:run-debug',
  viceStart: 'vice:start',
  viceStop: 'vice:stop',
  viceRun: 'vice:run',
  viceScreenshot: 'vice:screenshot',
  viceMemory: 'vice:memory',
  viceSetBreakpoint: 'vice:set-breakpoint',
  viceRemoveBreakpoint: 'vice:breakpoint-remove',
  viceWatchpointAdd: 'vice:watchpoint-add',
  viceWatchpointRemove: 'vice:watchpoint-remove',
  viceStep: 'vice:step',
  viceStepOver: 'vice:step-over',
  toolchainStatus: 'toolchain:status',
  updateCheck: 'update:check',
  updateDownload: 'update:download',
  updateInstall: 'update:install',
  aiStatus: 'ai:status',
  aiSetKey: 'ai:set-key',
  aiClearKey: 'ai:clear-key',
  aiTest: 'ai:test',
  aiSetModel: 'ai:set-model',
  aiSetProvider: 'ai:set-provider',
  chatSend: 'chat:send',
  chatAbort: 'chat:abort',
  agentRun: 'agent:run',
  agentAbort: 'agent:abort',
  agentConfirmResponse: 'agent:confirm-response',
  evBuildStatus: 'build:status',
  evViceState: 'vice:state',
  evChatDelta: 'chat:delta',
  evChatDone: 'chat:done',
  evChatError: 'chat:error',
  evAgentActivity: 'agent:activity',
  evAgentConfirm: 'agent:confirm',
  evAgentConfirmCancel: 'agent:confirm-cancel',
  evAgentDone: 'agent:done',
  evUpdateStatus: 'update:status',
  evShowAbout: 'app:show-about',
  evCloseProject: 'app:close-project-request'
} as const

// Typed surface exposed to the client as window.studio via contextBridge.
export interface StudioApi {
  app: {
    getSettings(): Promise<AppSettings>
    setSettings(partial: Partial<AppSettings>): Promise<AppSettings>
    createSampleProject(dir: string): Promise<ProjectConfig>
    /** Product version from `app.getVersion()`. */
    version(): Promise<string>
    /** Opens the packaged third-party notices with the OS default handler. */
    openNotices(): Promise<OpenNoticesResult>
    /** Fires when File → Close Project is chosen from the application menu. */
    onCloseProjectRequest(cb: () => void): () => void
  }
  project: {
    create(dir: string, partial: Partial<ProjectConfig>): Promise<ProjectConfig>
    open(dir: string): Promise<ProjectConfig>
    recent(): Promise<string[]>
    /** Deactivate the active project so the Welcome screen returns. */
    close(): Promise<void>
  }
  dialog: {
    pickDir(): Promise<string | null>
  }
  fs: {
    list(dir: string): Promise<FsEntry[]>
    read(path: string): Promise<string>
    write(path: string, content: string): Promise<void>
    writeBytes(path: string, bytes: number[]): Promise<void>
    stat(path: string): Promise<{ mtimeMs: number }>
  }
  creative: {
    preview(req: {
      kind: 'sprite' | 'charset' | 'charmap'
      assetPath: string
    }): Promise<{ ok: boolean; error?: string; prgPath?: string }>
  }
  sid: {
    preview(songPath: string): Promise<SidPreviewResult>
    stop(): Promise<{ ok: boolean }>
  }
  disk: {
    create(req: DiskCreateRequest): Promise<DiskResult>
    add(req: DiskAddRequest): Promise<DiskResult>
    list(req: DiskListRequest): Promise<DiskListResult>
    extract(req: DiskExtractRequest): Promise<DiskResult>
    exists(req: DiskExistsRequest): Promise<DiskExistsResult>
  }
  build: {
    run(req: BuildRequest): Promise<BuildResult>
    runStart(req: BuildRequest): Promise<BuildResult>
    runDebug(req: BuildRequest): Promise<BuildResult>
  }
  vice: {
    start(opts: ViceStartOptions): Promise<void>
    stop(): Promise<void>
    run(): Promise<void>
    screenshot(): Promise<{ dataUrl: string }>
    memory(req: { start: number; end: number; io?: boolean }): Promise<{ bytes: number[] }>
    setBreakpoint(addr: number): Promise<void>
    removeBreakpoint(id: number): Promise<void>
    addWatchpoint(start: number, end: number, kind: 'read' | 'write'): Promise<{ id: number }>
    removeWatchpoint(id: number): Promise<void>
    step(): Promise<void>
    stepOver(): Promise<void>
  }
  chat: {
    send(req: { message: string; activeFilePath?: string }): Promise<string>
    abort(): Promise<void>
    onDelta(cb: (event: ChatDeltaEvent) => void): () => void
    onDone(cb: (event: ChatDoneEvent) => void): () => void
    onError(cb: (event: ChatErrorEvent) => void): () => void
  }
  agent: {
    run(req: { message: string; mode: AgentMode }): Promise<string>
    abort(): Promise<void>
    confirmResponse(id: string, allow: boolean): Promise<void>
    onActivity(cb: (event: AgentActivity) => void): () => void
    onConfirm(cb: (event: AgentConfirmRequest) => void): () => void
    onConfirmCancel(cb: (event: AgentConfirmCancelEvent) => void): () => void
    onDone(cb: (event: AgentDoneEvent) => void): () => void
  }
  ai: {
    status(): Promise<AiStatus>
    setKey(key: string): Promise<AiStatus>
    clearKey(): Promise<AiStatus>
    test(): Promise<{ ok: boolean; message: string }>
    setModel(model: ModelChoice): Promise<AiStatus>
    /** Any OpenAI-compatible endpoint: base URL plus optional model ids. */
    setProvider(input: {
      baseUrl: string
      chatModel?: string
      agentModel?: string
    }): Promise<AiStatus>
  }
  toolchain: {
    status(): Promise<ToolchainStatus>
  }
  update: {
    check(): Promise<UpdateStatus>
    download(): Promise<void>
    install(): Promise<void>
    onStatus(cb: (status: UpdateStatus) => void): () => void
  }
  on(channel: string, cb: (payload: unknown) => void): () => void
}
