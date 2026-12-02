import type { ISearchResultChangeEvent } from '@xterm/addon-search'
import type { Terminal as XTermTerminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import type {
  TerminalAttachResult,
  TerminalExitEvent,
  TerminalAttachInput,
  TerminalOutputEvent,
  TerminalRestartInput,
  TerminalRestartResult,
  TerminalResizeResult,
} from '#/shared/terminal-types.ts'
import { terminalClient } from '#/web/terminal/client-facade.ts'
import { openExternalUrl } from '#/web/app/shell-client.ts'
import { loadTerminalFont, TerminalFontLoadError } from '#/web/terminal/components/terminal-font.ts'
import { translate } from '#/web/stores/i18n-vue.ts'
import {
  projectTerminalStartResultForClient,
  type TerminalStartResultWithController,
} from '#/web/terminal/components/terminal-session-projection.ts'
import {
  TerminalSessionRuntime,
  type TerminalAuthoritativeHydrationSource,
  type TerminalRuntimeAttemptToken,
  type TerminalRuntimeBinding,
  type TerminalRuntimeBindingClassification,
  sameTerminalRuntimeBinding,
} from '#/web/terminal/components/terminal-session-runtime.ts'
import { TerminalSessionView } from '#/web/terminal/components/terminal-session-view.ts'
import { readClientPageId } from '#/web/bridge/page-id.ts'
import {
  latestRenderedOutputCheckpoint,
  normalizeRenderedOutputCheckpoint,
  sameRenderedOutputBinding,
  TerminalRenderQueue,
  type RenderedOutputCheckpoint,
} from '#/web/terminal/components/terminal-render-queue.ts'
import { terminalLog } from '#/web/logger.ts'
import {
  createTerminalWriteFailureReporter,
  type TerminalWriteFailureReporter,
} from '#/web/terminal/components/terminal-write-failure-feedback.ts'
import { toast } from 'vue-sonner'
import { ClientRealtimeRequestError } from '#/web/realtime/client-realtime-request-error.ts'
import type {
  TerminalDescriptor,
  TerminalComposerMode,
  TerminalFocusRequest,
  TerminalInputWriter,
  TerminalPresentationRecovery,
  TerminalPresentationPendingOperation,
  TerminalSessionHydrationInput,
  TerminalSearchResult,
  TerminalVirtualKey,
} from '#/web/terminal/components/types.ts'
import type { TerminalIdentityViewModel, TerminalLifecycleViewModel } from '#/web/terminal/projection-types.ts'
const EMPTY_SEARCH_RESULT: TerminalSearchResult = { resultIndex: -1, resultCount: 0, found: false }

export type TerminalNotify = (
  ...notification: ['metadata'] | ['snapshot'] | ['projection-delta-revision', number]
) => void

interface PendingOutputWrite {
  data: string
  checkpoint: RenderedOutputCheckpoint
}

interface PendingInputWrite {
  binding: TerminalRuntimeBinding
  data: string
}

interface PendingResize {
  cols: number
  rows: number
  startEpoch: number
  terminalRuntimeSessionId: string
  terminalRuntimeGeneration: number
}

type TerminalResizeDispatch =
  | { kind: 'idle' }
  | { kind: 'scheduled'; proposal: PendingResize }
  | { kind: 'committing'; proposal: PendingResize; next: PendingResize | null }

interface InFlightTerminalStartOperation {
  attempt: TerminalRuntimeAttemptToken
  originEpoch: number
  promise: Promise<TerminalStartResultWithController | null>
}

/**
 * Owns one client terminal's xterm view and runtime-binding lifecycle.
 *
 * Attach, recovery, replay, input, resize, and view replacement remain here
 * because they coordinate the same xterm instance and start epoch. Splitting
 * those workflows would distribute cancellation and generation checks across
 * callbacks. Pure binding identity and render-checkpoint policy live in their
 * existing runtime and render-queue modules.
 */
export class TerminalSession {
  descriptor: TerminalDescriptor
  private readonly notify: TerminalNotify
  private readonly writeFailureReporter: TerminalWriteFailureReporter
  private readonly runtime = new TerminalSessionRuntime()
  private readonly view: TerminalSessionView
  private takeoverOperation: Promise<boolean> | null = null
  private presentationRecovery: TerminalPresentationRecovery | undefined
  private presentationPendingOperation: TerminalPresentationPendingOperation | undefined
  private startEpoch = 0
  private presentationAbortController: AbortController | null = null
  private resizeDispatch: TerminalResizeDispatch = { kind: 'idle' }
  private outputFlushFrame: number | null = null
  private renderQueue: TerminalRenderQueue | null = null
  private inFlightStartOperation: InFlightTerminalStartOperation | null = null
  private pendingOutput: PendingOutputWrite[] = []
  private pendingInputWrite: PendingInputWrite | null = null
  private inputFlushScheduled = false
  private composerTextDeliveryPending = false
  private renderedOutputCheckpoint: RenderedOutputCheckpoint | null = null
  private disposed = false

  constructor(
    descriptor: TerminalDescriptor,
    notify: TerminalNotify,
    writeFailureReporter: TerminalWriteFailureReporter = createTerminalWriteFailureReporter(),
  ) {
    this.descriptor = descriptor
    this.notify = notify
    this.writeFailureReporter = writeFailureReporter
    this.view = new TerminalSessionView({
      onInput: (data) => this.writeInput(data),
      onResize: ({ cols, rows }) => this.queueResize(cols, rows),
      onLayout: () => this.handleViewLayout(),
      onSearchResult: (event) => this.updateSearchResult(event),
      onProgress: (state, value) => this.updateProgress(state, value),
      onOpenExternalLink: (uri) => this.openExternalLink(uri),
    })
  }

  updateDescriptor(descriptor: TerminalDescriptor): void {
    this.descriptor = descriptor
  }

  attach(host: HTMLElement): void {
    if (this.disposed) return
    this.view.attach(host)
  }

  private handleViewLayout(): void {
    if (this.disposed || !this.view.isConnected()) return
    const term = this.view.currentTerminal()
    if (!term) {
      if (this.presentationRecovery !== 'failed' && this.shouldStartAttachedSession()) this.start()
      return
    }
    if (!this.view.isPresented()) return
    if (!this.view.fitNow()) return
    this.queueResize(term.cols, term.rows)
  }

  focus(request?: TerminalFocusRequest): boolean {
    if (this.disposed) {
      request?.onSettled?.()
      return false
    }
    // A session may exist in the client projection before its component-owned view
    // has reached a stable mount. Keep the presentation-level focus intent
    // pending at that boundary so StrictMode's synthetic mount cleanup cannot
    // settle an intent that the stable mount still needs to fulfil.
    if (!this.view.isConnected()) return false
    if (!this.shouldStartAttachedSession()) {
      request?.onSettled?.()
      return false
    }
    if (!request && !this.view.isPresented()) return false
    this.view.focus(request)
    return true
  }

  private shouldStartAttachedSession(): boolean {
    // A mounted panel is only presentation capacity. Until authoritative
    // hydration supplies an addressable server binding (generation 0 for a
    // prepared session or a bound generation), there is nothing to attach.
    if (!this.runtime.addressableRuntimeBinding()) return false
    if (this.runtime.currentAttemptToken()) {
      return (
        !this.runtime.currentAttemptIsIndeterminate() &&
        (this.runtime.isController() || this.runtime.clientRole() === 'unowned')
      )
    }
    const phase = this.runtime.phase()
    if (phase !== 'opening' && phase !== 'open') return false
    return this.runtime.isController() || this.runtime.clientRole() === 'unowned'
  }

  resynchronizeConnectedView(): void {
    if (this.disposed || !this.view.isConnected()) return
    this.setPresentationRecovery(undefined)
    const transientChanged = this.replaceActiveView()
    if (transientChanged) this.notify('snapshot')
  }

  detach(host: HTMLElement): void {
    if (!this.view.detach(host)) return
    this.setPresentationRecovery(undefined)
    if (this.destroyActiveView()) this.notify('snapshot')
  }

  restart(): void {
    if (this.disposed) return
    const attempt = this.runtime.prepareRestart()
    if (!attempt) return
    if (this.presentationRecovery === 'failed') this.setPresentationRecovery(undefined)
    this.replaceActiveView(attempt)
    this.notify('metadata')
  }

  closeComposer(): boolean {
    if (this.disposed) return false
    if (this.runtime.closeComposer()) this.notify('snapshot')
    return true
  }

  openComposer(): boolean {
    if (this.disposed) return false
    if (this.runtime.openComposer()) this.notify('snapshot')
    return true
  }

  setComposerMode(mode: TerminalComposerMode): boolean {
    if (this.disposed) return false
    if (this.runtime.setComposerMode(mode)) this.notify('snapshot')
    return true
  }

  setComposerDraft(draft: string): boolean {
    if (this.disposed) return false
    if (this.runtime.setComposerDraft(draft)) this.notify('snapshot')
    return true
  }

  replaceComposerDraft(expectedDraft: string, draft: string): boolean {
    if (this.disposed) return false
    const changed = this.runtime.replaceComposerDraft(expectedDraft, draft)
    if (changed) this.notify('snapshot')
    return changed
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.presentationRecovery = undefined
    this.presentationPendingOperation = undefined
    this.presentationAbortController?.abort()
    this.presentationAbortController = null
    this.view.blurIfFocused()
    this.runtime.markClosing()
    this.destroyActiveView()
    this.view.disposeFrame()
  }

  snapshot() {
    const snapshot = this.runtime.snapshot()
    if (!this.takeoverOperation && !this.presentationRecovery && !this.presentationPendingOperation) return snapshot
    return {
      ...snapshot,
      ...(this.takeoverOperation ? { takeoverPending: true } : {}),
      ...(this.presentationRecovery ? { presentationRecovery: this.presentationRecovery } : {}),
      ...(this.presentationPendingOperation ? { presentationPendingOperation: this.presentationPendingOperation } : {}),
    }
  }

  isVisible(): boolean {
    return this.view.isVisible()
  }

  private writeInput(data: string): void {
    const binding = this.currentWritableInputBinding()
    if (binding) this.enqueueInput(binding, data)
  }

  captureInputWriter(): TerminalInputWriter | null {
    const binding = this.currentWritableInputBinding()
    if (!binding) return null
    return (data) => this.enqueueInput(binding, data)
  }

  sendVirtualKey(key: TerminalVirtualKey): void {
    if (!this.currentWritableInputBinding()) return
    this.view.sendVirtualKey(key)
  }

  sendComposerText(text: string): Promise<boolean> {
    return this.deliverComposerText(text, () => {})
  }

  submitComposerText(text: string): Promise<boolean> {
    return this.deliverComposerText(text, (deliveredBinding) => {
      // Enter may follow only while the same runtime generation remains
      // writable: a replacement PTY must never receive the second half of an
      // older composed submission.
      const currentBinding = this.currentWritableInputBinding()
      if (currentBinding && sameTerminalRuntimeBinding(currentBinding, deliveredBinding)) {
        this.view.sendVirtualKey('enter')
      }
    })
  }

  private async deliverComposerText(
    text: string,
    onDelivered: (deliveredBinding: TerminalRuntimeBinding) => void,
  ): Promise<boolean> {
    if (this.composerTextDeliveryPending || !text) return false
    const submittedBinding = this.currentWritableInputBinding()
    if (!submittedBinding) return false
    this.composerTextDeliveryPending = true
    try {
      if (!this.view.pasteText(text)) return false
      // The body must reach the PTY before this Composer action is accepted.
      // For submission, this also keeps the following Enter in a separate
      // ordered delivery step instead of letting input batching merge them.
      if (!(await this.flushInput())) return false
      // Once the body input is accepted, the Composer draft has been delivered
      // and must not be offered for automatic redelivery. History follows that
      // accepted boundary even if controller ownership changes afterwards.
      if (!this.disposed && this.runtime.recordComposerHistory(text)) this.notify('snapshot')
      onDelivered(submittedBinding)
      return true
    } finally {
      this.composerTextDeliveryPending = false
    }
  }

  private currentWritableInputBinding(): TerminalRuntimeBinding | null {
    if (!this.view.isPresented() || !this.view.currentTerminal() || !this.runtime.canSendInput()) return null
    return this.runtime.currentRuntimeBinding()
  }

  private enqueueInput(binding: TerminalRuntimeBinding, data: string): boolean {
    if (!data || !this.isCurrentInputBinding(binding)) return false
    const pending = this.pendingInputWrite
    if (pending && !sameTerminalRuntimeBinding(pending.binding, binding)) {
      throw new Error('terminal input queue contains conflicting runtime bindings')
    }
    this.pendingInputWrite = pending ? { binding: pending.binding, data: pending.data + data } : { binding, data }
    this.scheduleInputFlush()
    return true
  }

  private scheduleInputFlush(): void {
    if (this.disposed || this.inputFlushScheduled) return
    this.inputFlushScheduled = true
    queueMicrotask(() => {
      this.inputFlushScheduled = false
      void this.flushInput()
    })
  }

  private async flushInput(): Promise<boolean> {
    if (this.disposed) return false
    const pending = this.pendingInputWrite
    this.pendingInputWrite = null
    if (!pending || !this.isCurrentInputBinding(pending.binding)) return false
    const { terminalRuntimeSessionId, terminalRuntimeGeneration } = pending.binding
    try {
      const result = await terminalClient.write({
        terminalRuntimeSessionId,
        terminalRuntimeGeneration,
        data: pending.data,
      })
      if (result.status === 'accepted') return true
      if (!this.isCurrentInputBinding(pending.binding)) return false
      this.writeFailureReporter.report({ terminalRuntimeSessionId, failure: { kind: 'result', result } })
      return false
    } catch (err) {
      if (!this.isCurrentInputBinding(pending.binding)) return false
      this.writeFailureReporter.report({
        terminalRuntimeSessionId,
        failure: { kind: 'error', error: err },
      })
      return false
    }
  }

  private isCurrentInputBinding(binding: TerminalRuntimeBinding): boolean {
    if (this.disposed || !this.runtime.canSendInput()) return false
    const current = this.runtime.currentRuntimeBinding()
    return current !== null && sameTerminalRuntimeBinding(current, binding)
  }

  private flushResize(): void {
    const dispatch = this.resizeDispatch
    if (dispatch.kind !== 'scheduled') return
    const terminalRuntimeSessionId = this.runtime.currentTerminalRuntimeSessionId()
    const terminalRuntimeGeneration = this.runtime.currentTerminalRuntimeGeneration()
    const resize = dispatch.proposal
    if (!terminalRuntimeSessionId || terminalRuntimeGeneration === null) {
      this.resizeDispatch = { kind: 'idle' }
      return
    }
    if (
      resize.startEpoch !== this.startEpoch ||
      resize.terminalRuntimeSessionId !== terminalRuntimeSessionId ||
      resize.terminalRuntimeGeneration !== terminalRuntimeGeneration ||
      !this.view.isPresented()
    ) {
      this.resizeDispatch = { kind: 'idle' }
      return
    }
    if (!this.runtime.isController()) {
      this.resizeDispatch = { kind: 'idle' }
      return
    }
    const { cols, rows } = resize
    const canonicalSize = this.runtime.currentCanonicalSize()
    if (canonicalSize?.cols === cols && canonicalSize.rows === rows) {
      this.resizeDispatch = { kind: 'idle' }
      return
    }
    this.resizeDispatch = { kind: 'committing', proposal: resize, next: null }
    void this.commitResize(resize)
  }

  private async commitResize(proposal: PendingResize): Promise<void> {
    const outcome = await requestTerminalResizeOutcome(proposal)
    this.finishResizeCommit(proposal, outcome.result, outcome.error)
  }

  private finishResizeCommit(proposal: PendingResize, result: TerminalResizeResult, error: unknown): void {
    const dispatch = this.resizeDispatch
    if (dispatch.kind !== 'committing' || !sameResizeProposal(dispatch.proposal, proposal)) return
    if (!this.isCurrentResizeProposal(proposal)) {
      this.resizeDispatch = { kind: 'idle' }
      return
    }
    if (
      !result.ok ||
      result.terminalRuntimeSessionId !== proposal.terminalRuntimeSessionId ||
      result.terminalRuntimeGeneration !== proposal.terminalRuntimeGeneration ||
      result.canonicalSize.cols !== proposal.cols ||
      result.canonicalSize.rows !== proposal.rows
    ) {
      this.resizeDispatch = { kind: 'idle' }
      terminalLog.warn('terminal resize was not committed; recovering the authoritative frame', {
        terminalRuntimeSessionId: proposal.terminalRuntimeSessionId,
        cols: proposal.cols,
        rows: proposal.rows,
        error,
      })
      this.replaceActiveView(undefined, { preserveTransientState: true })
      return
    }
    const commit = this.runtime.commitResizeResult(result)
    if (!commit.accepted) {
      const next = dispatch.next
      if (next) this.scheduleResize(next)
      else this.resizeDispatch = { kind: 'idle' }
      return
    }
    if (commit.changed) this.notify('metadata')
    const next = dispatch.next
    if (!next) {
      this.resizeDispatch = { kind: 'idle' }
      return
    }
    this.scheduleResize(next)
  }

  private isCurrentResizeProposal(proposal: PendingResize): boolean {
    return (
      !this.disposed &&
      this.startEpoch === proposal.startEpoch &&
      this.view.isPresented() &&
      this.runtime.isController() &&
      this.runtime.currentTerminalRuntimeSessionId() === proposal.terminalRuntimeSessionId &&
      this.runtime.currentTerminalRuntimeGeneration() === proposal.terminalRuntimeGeneration
    )
  }

  findNext(term: string, incremental = false): TerminalSearchResult {
    return this.find(term, 'next', incremental)
  }

  findPrevious(term: string): TerminalSearchResult {
    return this.find(term, 'previous', false)
  }

  clearSearch(): void {
    this.view.clearSearch()
    this.setSearchResult(null)
  }

  scrollToBottom(): void {
    this.view.scrollToBottom()
  }

  readCopyText(): string | null {
    if (this.disposed || !this.runtime.isController()) return null
    return this.view.readCopyText()
  }

  currentTerminalRuntimeSessionId(): string | null {
    return this.runtime.currentTerminalRuntimeSessionId()
  }

  currentRuntimeBinding(): TerminalRuntimeBinding | null {
    return this.runtime.currentRuntimeBinding()
  }

  controlsTerminal(): boolean {
    return this.runtime.isController()
  }

  addressableRuntimeBinding(): TerminalRuntimeBinding | null {
    return this.runtime.addressableRuntimeBinding()
  }

  classifyRuntimeBinding(binding: TerminalRuntimeBinding): TerminalRuntimeBindingClassification {
    return this.runtime.classifyRuntimeBinding(binding)
  }

  hydrate(input: TerminalSessionHydrationInput, source: TerminalAuthoritativeHydrationSource = 'snapshot'): void {
    const previousBinding = this.runtime.currentRuntimeBinding()
    const couldAttach = this.shouldStartAttachedSession()
    const hydration = this.runtime.hydrateRepoSession(
      {
        terminalRuntimeSessionId: input.terminalRuntimeSessionId,
        terminalRuntimeGeneration: input.terminalRuntimeGeneration,
        identityRevision: input.identityRevision,
        phase: input.phase,
        message: input.message,
        processName: input.processName,
        canonicalTitle: input.canonicalTitle ?? null,
        role: input.role,
        controllerStatus: input.controllerStatus,
        canonicalSize: input.canonicalSize,
      },
      source,
    )
    if (hydration.disposition === 'staged') {
      if (hydration.activationPending) this.notify('metadata')
      return
    }
    if (hydration.disposition === 'ignored') return
    this.applyRuntimeUpdate(hydration.changed, previousBinding, couldAttach)
  }

  private applyRuntimeUpdate(
    changed: boolean,
    previousBinding: TerminalRuntimeBinding | null,
    couldAttach: boolean,
    notifyChange = true,
  ): void {
    const canAttach = this.shouldStartAttachedSession()
    const attachmentEligibilityChanged = couldAttach !== canAttach
    if (!changed && !attachmentEligibilityChanged) return
    this.reconcileViewOwnership(previousBinding, canAttach, attachmentEligibilityChanged)
    if (notifyChange) this.notify('metadata')
  }

  pendingAuthoritativeRuntimeBinding(): TerminalRuntimeBinding | null {
    return this.runtime.pendingAuthoritativeRuntimeBinding()
  }

  commitPendingAuthoritativeHydration(binding: TerminalRuntimeBinding): boolean {
    const previousBinding = this.runtime.currentRuntimeBinding()
    const couldAttach = this.shouldStartAttachedSession()
    const committed = this.runtime.commitPendingAuthoritativeHydration(binding)
    if (!committed.accepted) return false
    this.applyRuntimeUpdate(committed.changed, previousBinding, couldAttach, false)
    return true
  }

  private applySettledStagedHydration(): void {
    if (!this.runtime.pendingAuthoritativeRuntimeBinding()) return
    this.notify('metadata')
  }

  handleOutput(event: TerminalOutputEvent): void {
    if (this.isOutputAlreadyRendered(event)) return
    const result = this.runtime.handleOutput(event)
    if (result.changed) this.notify('metadata')
    if (result.output && this.runtime.isController()) {
      this.queueOutput(result.output, this.checkpointFromOutputEvent(event))
    }
  }

  handleIdentity(event: TerminalIdentityViewModel): void {
    const previousBinding = this.runtime.currentRuntimeBinding()
    const couldAttach = this.shouldStartAttachedSession()
    const identity = this.runtime.handleIdentity(event)
    if (identity.accepted) this.applyRuntimeUpdate(identity.changed, previousBinding, couldAttach)
  }

  handleLifecycle(event: TerminalLifecycleViewModel): void {
    // Lifecycle updates never touch the xterm. They are pure state
    // mutations: phase and message. The teardown
    // decision is gated by `handleIdentity`; a phase-only change
    // is rendered into the snapshot (and only the snapshot) so
    // the user sees the new phase banner without losing the
    // existing xterm.
    const changed = this.runtime.handleLifecycle(event)
    if (!changed) return
    if (this.runtime.phase() !== 'open') this.setPresentationRecovery(undefined)
    this.notify('metadata')
  }

  private reconcileViewOwnership(
    previousBinding: TerminalRuntimeBinding | null,
    canAttach: boolean,
    attachmentEligibilityChanged: boolean,
  ): void {
    const binding = this.runtime.currentRuntimeBinding()
    const bindingChanged = previousBinding !== null && !sameTerminalRuntimeBinding(previousBinding, binding)
    if (attachmentEligibilityChanged && !canAttach && this.presentationAbortController) {
      const attempt = this.runtime.currentAttemptToken()
      const dispatched = this.inFlightStartOperation?.attempt
      // Only retire local admission here. A dispatched request still settles against the runtime.
      if (
        attempt &&
        !this.runtime.currentAttemptIsIndeterminate() &&
        (!dispatched || !sameAttempt(attempt, dispatched))
      ) {
        this.runtime.cancelStartAttempt(attempt)
      }
      this.destroyActiveView({ preserveTransientState: true })
    }
    if (bindingChanged || attachmentEligibilityChanged || this.runtime.clientRole() === 'viewer') {
      this.setPresentationRecovery(undefined)
    }
    if (this.view.currentTerminal() && (bindingChanged || !this.runtime.isController())) {
      if (bindingChanged && this.runtime.isController()) {
        this.replaceActiveView(undefined, { preserveTransientState: true })
        return
      }
      this.destroyActiveView({ preserveTransientState: true })
    }
    if (!this.view.isConnected() || this.view.currentTerminal()) return
    if (canAttach) this.start()
  }

  handleServerTitle(canonicalTitle: string | null, processName: string): void {
    if (this.runtime.updateTitle(canonicalTitle, processName)) this.notify('metadata')
  }

  handleExit(event: TerminalExitEvent): boolean {
    if (!this.runtime.handleExit(event)) return false
    this.flushOutput(event)
    this.view.blurIfFocused()
    return true
  }

  async takeover(): Promise<boolean> {
    if (this.disposed) return false
    if (this.runtime.isController()) return true
    if (this.takeoverOperation) return this.takeoverOperation
    const binding = this.runtime.currentRuntimeBinding()
    if (!binding || this.view.currentTerminal() || !this.view.isConnected() || !this.view.canOpenTerminal()) {
      return false
    }
    const epoch = (this.startEpoch += 1)
    const operation = this.takeoverAsync(epoch, binding)
    this.takeoverOperation = operation
    this.notify('metadata')
    try {
      return await operation
    } finally {
      if (this.takeoverOperation === operation) {
        this.takeoverOperation = null
        this.notify('metadata')
      }
    }
  }

  private async takeoverAsync(epoch: number, binding: TerminalRuntimeBinding): Promise<boolean> {
    const presentationAbortController = this.beginPendingPresentation()
    try {
      const term = await this.openPhase(epoch)
      this.assertCurrentStart(epoch, term)
      const result = await terminalClient.takeover({
        ...binding,
        cols: term.cols,
        rows: term.rows,
      })
      const current = this.runtime.currentRuntimeBinding()
      if (
        !result.ok ||
        !current ||
        current.terminalRuntimeSessionId !== binding.terminalRuntimeSessionId ||
        current.terminalRuntimeGeneration !== binding.terminalRuntimeGeneration
      ) {
        if (this.isCurrentStart(epoch, term)) this.destroyActiveView({ preserveTransientState: true })
        return false
      }
      const metadata = this.runtime.applyTakeover(result)
      if (!this.runtime.isController()) {
        if (this.isCurrentStart(epoch, term)) this.destroyActiveView({ preserveTransientState: true })
        if (metadata.changed) this.notify('metadata')
        return false
      }
      this.setPresentationRecovery('pending')
      if (metadata.changed) this.notify('metadata')
      if (!this.isCurrentStart(epoch, term)) {
        if (this.view.isConnected()) this.start()
        return true
      }
      const attempt = this.runtime.startAttaching()
      void this.bindAndPresent(epoch, attempt, term, presentationAbortController)
      return true
    } catch (error) {
      if (this.isCurrentStartEpoch(epoch)) this.destroyActiveView({ preserveTransientState: true })
      if (!(error instanceof StartCancelledError)) {
        terminalLog.warn('takeover failed for terminal session', {
          terminalRuntimeSessionId: binding.terminalRuntimeSessionId,
          error,
        })
      }
      if (error instanceof StartCancelledError) return false
      throw error
    }
  }

  retryPresentation(): boolean {
    if (
      this.disposed ||
      this.presentationRecovery !== 'failed' ||
      this.view.currentTerminal() ||
      !this.view.isConnected() ||
      !this.view.canOpenTerminal() ||
      !this.shouldStartAttachedSession()
    ) {
      return false
    }
    this.setPresentationRecovery(undefined)
    this.start()
    return true
  }

  private start(preparedAttempt?: TerminalRuntimeAttemptToken): void {
    if (
      this.disposed ||
      this.presentationRecovery === 'failed' ||
      this.view.currentTerminal() ||
      !this.view.isConnected() ||
      !this.view.canOpenTerminal()
    )
      return
    const epoch = (this.startEpoch += 1)
    let attempt = preparedAttempt ?? null
    const currentAttempt = this.runtime.currentAttemptToken()
    if (!attempt && currentAttempt) {
      attempt = currentAttempt
    } else if (!attempt) {
      attempt = this.runtime.startAttaching()
    }
    if (!attempt) return
    if (this.runtime.currentAttemptIsIndeterminate()) return
    void this.startAsync(epoch, attempt)
  }

  private async startAsync(epoch: number, attempt: TerminalRuntimeAttemptToken): Promise<void> {
    const presentationAbortController = this.beginPendingPresentation()
    const recovery = this.runtime.phase() === 'open' ? 'pending' : this.presentationRecovery
    this.publishPresentationState(recovery, 'font-load')
    let term: XTermTerminal
    try {
      term = await this.openPhase(epoch)
    } catch (error) {
      this.failPresentationStart(epoch, attempt, error)
      return
    }
    await this.bindAndPresent(epoch, attempt, term, presentationAbortController)
  }

  private beginPendingPresentation(): AbortController {
    const controller = new AbortController()
    this.presentationAbortController?.abort()
    this.presentationAbortController = controller
    return controller
  }

  private async bindAndPresent(
    epoch: number,
    attempt: TerminalRuntimeAttemptToken,
    term: XTermTerminal,
    presentationAbortController: AbortController,
  ): Promise<boolean> {
    let currentAttempt = attempt
    try {
      binding: for (;;) {
        this.assertCurrentStart(epoch, term)
        this.setPresentationPendingOperation(currentAttempt.operation === 'restart' ? 'server-restart' : 'server-sync')
        const result = await this.ipcPhase(epoch, currentAttempt, term)
        if (!result) {
          this.assertCurrentStart(epoch, term)
          if (!this.runtime.isController()) {
            this.discardPresentationWithoutController()
            return false
          }
          currentAttempt = this.runtime.startAttaching()
          continue
        }
        if (result.frame === 'snapshot') {
          this.setPresentationPendingOperation('snapshot-replay')
          await this.replayPhase(epoch, term, result)
        }
        this.assertCurrentStart(epoch, term)
        if (!this.runtime.isController()) {
          this.discardPresentationWithoutController()
          return false
        }
        if (!this.view.fitNow()) throw new StartCancelledError()
        const canonicalSize = this.runtime.currentCanonicalSize()
        if (
          this.runtime.phase() === 'open' &&
          (canonicalSize?.cols !== term.cols || canonicalSize.rows !== term.rows)
        ) {
          currentAttempt = this.runtime.startAttaching()
          continue
        }
        this.assertCurrentStart(epoch, term)
        this.setPresentationPendingOperation('viewport-render')
        const presentation = await this.view.present(term, presentationAbortController.signal)
        if (presentation === 'cancelled') throw new StartCancelledError()
        if (presentation === 'presented') break binding
        if (!this.view.fitNow()) throw new StartCancelledError()
        this.assertCurrentStart(epoch, term)
        if (this.runtime.phase() === 'open') {
          currentAttempt = this.runtime.startAttaching()
          continue binding
        }
      }
      this.assertCurrentStart(epoch, term)
      if (this.presentationAbortController === presentationAbortController) this.presentationAbortController = null
      this.setPresentationRecovery(undefined)
      this.flushOutput()
      this.queueResize(term.cols, term.rows)
      return true
    } catch (err) {
      this.failPresentationStart(epoch, currentAttempt, err)
      return false
    }
  }

  private failPresentationStart(epoch: number, attempt: TerminalRuntimeAttemptToken, error: unknown): void {
    if (!this.isCurrentStartEpoch(epoch)) return
    const indeterminate = this.runtime.currentAttemptIsIndeterminate()
    const resolution = this.runtime.cancelStartAttempt(attempt)
    const fontError = error instanceof TerminalFontLoadError ? error : null
    const nextPresentationRecovery = (() => {
      if (resolution !== 'restored' || indeterminate || (!fontError && this.presentationRecovery !== 'pending')) {
        return this.presentationRecovery
      }
      return error instanceof StartCancelledError ? undefined : 'failed'
    })()
    const presentationStateChanged = this.updatePresentationState(nextPresentationRecovery, undefined)
    if (resolution === 'staged') {
      this.applySettledStagedHydration()
    }
    this.destroyActiveView({ preserveTransientState: true })
    if (resolution === 'restored') {
      this.notify('metadata')
    } else if (resolution !== 'staged' && presentationStateChanged) {
      this.notify('snapshot')
    }
    if (!(error instanceof StartCancelledError)) {
      terminalLog.warn('terminal presentation failed', {
        terminalRuntimeSessionId: this.runtime.addressableRuntimeBinding()?.terminalRuntimeSessionId ?? null,
        error,
      })
    }
    if (fontError) toast.error(translate(fontError.messageKey), { id: 'terminal-font-load' })
  }

  private async openPhase(epoch: number): Promise<XTermTerminal> {
    await loadTerminalFont()
    if (this.disposed || this.startEpoch !== epoch || this.view.currentTerminal() || !this.view.canOpenTerminal())
      throw new StartCancelledError()
    const term = this.view.openTerminal()
    this.renderQueue = new TerminalRenderQueue(term, {
      isCurrent: () => !this.disposed && this.view.currentTerminal() === term,
      isCheckpointRendered: (checkpoint) => this.isCheckpointRendered(checkpoint),
      markOutputRendered: (checkpoint) => this.markOutputRendered(checkpoint),
    })
    if (!this.view.fitNow()) throw new StartCancelledError()
    this.assertCurrentStart(epoch, term)
    return term
  }

  private async ipcPhase(
    epoch: number,
    attempt: TerminalRuntimeAttemptToken,
    term: XTermTerminal,
  ): Promise<TerminalStartResultWithController | null> {
    this.assertCurrentStart(epoch, term)
    const existing = this.inFlightStartOperation
    if (existing && !sameAttempt(existing.attempt, attempt)) {
      try {
        await existing.promise
      } finally {
        this.clearInFlightStartOperation(existing)
      }
      this.assertCurrentStart(epoch, term)
      return null
    }
    const operation = this.startOperation(attempt, term, epoch)
    let result: TerminalStartResultWithController | null
    try {
      result = await operation.promise
    } finally {
      this.clearInFlightStartOperation(operation)
    }
    this.assertCurrentStart(epoch, term)
    if (result) return operation.originEpoch === epoch ? result : null
    // This is best-effort presentation feedback, not start authority. Clear the
    // known stale label at this existing failure boundary before view teardown
    // invalidates the epoch. Failure UI already takes precedence and later work
    // overwrites the label, so an attempt-owned cleanup protocol would add
    // coordination without protecting lifecycle, authority, or accepted input.
    this.setPresentationPendingOperation(undefined)
    if (this.runtime.currentAttemptIsIndeterminate()) {
      this.suspendActiveViewForAuthoritativeRecovery()
    } else {
      this.destroyActiveView({ preserveTransientState: true })
    }
    throw new StartCancelledError()
  }

  private startOperation(
    attempt: TerminalRuntimeAttemptToken,
    term: XTermTerminal,
    originEpoch: number,
  ): InFlightTerminalStartOperation {
    const current = this.inFlightStartOperation
    if (current) {
      if (sameAttempt(current.attempt, attempt)) return current
      throw new Error('conflicting terminal start operation')
    }
    const completion = Promise.withResolvers<TerminalStartResultWithController | null>()
    const operation: InFlightTerminalStartOperation = { attempt, originEpoch, promise: completion.promise }
    this.inFlightStartOperation = operation
    void this.executeStartOperation(attempt, term).then(completion.resolve, completion.reject)
    return operation
  }

  private async executeStartOperation(
    attempt: TerminalRuntimeAttemptToken,
    term: XTermTerminal,
  ): Promise<TerminalStartResultWithController | null> {
    const restart = attempt.operation === 'restart'
    const requestedSize = { cols: term.cols, rows: term.rows }
    const terminalRuntimeSessionId = restart
      ? this.runtime.restartingTerminalRuntimeSessionId()
      : this.runtime.currentTerminalRuntimeSessionId()
    if (!terminalRuntimeSessionId) {
      const failed = this.runtime.failStartAttempt(attempt, 'error.invalid-arguments')
      if (failed.resolution === 'staged') this.applySettledStagedHydration()
      else if (failed.accepted && failed.changed) this.notify('metadata')
      return null
    }

    let result: TerminalAttachResult | TerminalRestartResult
    try {
      result = restart
        ? await terminalClient.restart(this.terminalRestartInput(terminalRuntimeSessionId, term))
        : await terminalClient.attach(this.terminalAttachInput(terminalRuntimeSessionId, term))
    } catch (error) {
      const indeterminate = error instanceof ClientRealtimeRequestError && error.delivery === 'indeterminate'
      if (indeterminate) this.runtime.markStartAttemptIndeterminate(attempt)
      const resolution = this.runtime.cancelStartAttempt(attempt)
      if (resolution === 'staged') this.applySettledStagedHydration()
      else if (resolution === 'restored') {
        if (indeterminate || this.presentationRecovery === 'pending') this.setPresentationRecovery('failed')
        else this.notify('metadata')
      }
      terminalLog.warn(
        indeterminate
          ? 'terminal start delivery is indeterminate; failing the local presentation attempt'
          : 'terminal start request failed before an authoritative response',
        {
          terminalRuntimeSessionId,
          operation: attempt.operation,
          error,
        },
      )
      return null
    }

    if (!result.ok) {
      if (this.failPresentationRecoveryAttempt(attempt)) return null
      const failed = this.runtime.failStartAttempt(attempt, result.message)
      if (failed.resolution === 'staged') this.applySettledStagedHydration()
      else if (failed.accepted && failed.changed) this.notify('metadata')
      return null
    }

    const projected = this.withLocalController(result)
    if (
      projected.role === 'controller' &&
      projected.phase === 'open' &&
      (projected.canonicalSize.cols !== requestedSize.cols || projected.canonicalSize.rows !== requestedSize.rows)
    ) {
      throw new Error('terminal start response did not commit the requested controller geometry')
    }
    const committed = this.runtime.commitAttachResult(attempt, projected)
    if (!committed.accepted) {
      const admittedAttempt = this.runtime.currentAttemptToken()
      const attemptStillCurrent = admittedAttempt !== null && sameAttempt(admittedAttempt, attempt)
      if (attemptStillCurrent) {
        if (this.failPresentationRecoveryAttempt(attempt)) {
          terminalLog.warn('terminal recovery attach response violated the admitted generation transition', {
            terminalRuntimeSessionId,
            terminalRuntimeGeneration: projected.terminalRuntimeGeneration,
          })
          return null
        }
        const failed = this.runtime.failStartAttempt(attempt, 'error.unavailable')
        if (failed.resolution === 'staged') this.applySettledStagedHydration()
        else if (failed.accepted && failed.changed) this.notify('metadata')
        terminalLog.warn('terminal start response violated the admitted generation transition', {
          terminalRuntimeSessionId,
          operation: attempt.operation,
          terminalRuntimeGeneration: projected.terminalRuntimeGeneration,
        })
      }
      return null
    }
    if (committed.resolution === 'staged') {
      this.applySettledStagedHydration()
      return null
    }
    if (committed.changed) this.notify('metadata')
    this.notifyAttachProjectionRevision(projected)
    return projected
  }

  private clearInFlightStartOperation(operation: InFlightTerminalStartOperation): void {
    if (this.inFlightStartOperation === operation) this.inFlightStartOperation = null
  }

  private failPresentationRecoveryAttempt(attempt: TerminalRuntimeAttemptToken): boolean {
    if (attempt.operation !== 'attach' || this.presentationRecovery !== 'pending') return false
    const resolution = this.runtime.cancelStartAttempt(attempt)
    if (resolution === 'staged') {
      this.applySettledStagedHydration()
      return true
    }
    if (resolution !== 'restored') return false
    this.setPresentationRecovery('failed')
    return true
  }

  private setPresentationRecovery(next: TerminalPresentationRecovery | undefined): void {
    const nextPendingOperation = next === 'pending' ? this.presentationPendingOperation : undefined
    this.publishPresentationState(next, nextPendingOperation)
  }

  private setPresentationPendingOperation(next: TerminalPresentationPendingOperation | undefined): void {
    this.publishPresentationState(this.presentationRecovery, next)
  }

  private publishPresentationState(
    recovery: TerminalPresentationRecovery | undefined,
    pendingOperation: TerminalPresentationPendingOperation | undefined,
  ): void {
    const recoveryChanged = this.presentationRecovery !== recovery
    if (!this.updatePresentationState(recovery, pendingOperation)) return
    this.notify(recoveryChanged ? 'metadata' : 'snapshot')
  }

  private updatePresentationState(
    recovery: TerminalPresentationRecovery | undefined,
    pendingOperation: TerminalPresentationPendingOperation | undefined,
  ): boolean {
    if (this.presentationRecovery === recovery && this.presentationPendingOperation === pendingOperation) return false
    this.presentationRecovery = recovery
    this.presentationPendingOperation = pendingOperation
    return true
  }

  private discardPresentationWithoutController(): void {
    this.destroyActiveView({ preserveTransientState: true })
    this.setPresentationRecovery(undefined)
  }

  private async replayPhase(
    epoch: number,
    term: XTermTerminal,
    result: Extract<TerminalStartResultWithController, { frame: 'snapshot' }>,
  ): Promise<void> {
    await this.replayActiveView(epoch, term, result.snapshot, {
      terminalRuntimeSessionId: result.terminalRuntimeSessionId,
      terminalRuntimeGeneration: result.terminalRuntimeGeneration,
      seq: result.snapshotSeq,
    })
    this.assertCurrentStart(epoch, term)
  }

  private notifyAttachProjectionRevision(result: TerminalStartResultWithController): void {
    if (result.terminalProjectionEffect.kind === 'delta') {
      this.notify('projection-delta-revision', result.terminalProjectionEffect.revision)
    }
  }

  private assertCurrentStart(epoch: number, term: XTermTerminal): void {
    if (this.disposed || this.startEpoch !== epoch || this.view.currentTerminal() !== term) {
      throw new StartCancelledError()
    }
  }

  private terminalAttachInput(terminalRuntimeSessionId: string, term: XTermTerminal): TerminalAttachInput {
    const terminalRuntimeGeneration = this.runtime.currentTerminalRuntimeGeneration()
    if (terminalRuntimeGeneration === null) throw new StartCancelledError()
    return {
      terminalRuntimeSessionId,
      terminalRuntimeGeneration,
      cols: term.cols,
      rows: term.rows,
    }
  }

  private terminalRestartInput(terminalRuntimeSessionId: string, term: XTermTerminal): TerminalRestartInput {
    const retiring = this.runtime.retiringRuntimeBinding()
    if (!retiring) throw new StartCancelledError()
    return {
      terminalRuntimeSessionId,
      terminalRuntimeGeneration: retiring.terminalRuntimeGeneration,
      cols: term.cols,
      rows: term.rows,
    }
  }

  private withLocalController(
    result: Extract<TerminalAttachResult | TerminalRestartResult, { ok: true }>,
  ): TerminalStartResultWithController {
    const clientId = readClientPageId()
    return projectTerminalStartResultForClient(result, clientId)
  }

  private async replayActiveView(
    epoch: number,
    term: XTermTerminal,
    replay: string,
    replayCheckpoint: RenderedOutputCheckpoint,
  ): Promise<void> {
    const replayGeneration = this.runtime.beginReplay(replayCheckpoint)
    try {
      const applied = await this.enqueueRenderReplace(term, replay, replayCheckpoint)
      if (!applied) this.runtime.drainReplay(replayGeneration)
    } finally {
      if (this.isCurrentStart(epoch, term)) {
        for (const event of this.runtime.finishReplay(replayGeneration)) {
          this.queueOutput(event.data, this.checkpointFromOutputEvent(event))
        }
      } else {
        this.runtime.drainReplay(replayGeneration)
      }
    }
  }

  private queueResize(cols: number, rows: number): void {
    const terminalRuntimeSessionId = this.runtime.currentTerminalRuntimeSessionId()
    const terminalRuntimeGeneration = this.runtime.currentTerminalRuntimeGeneration()
    if (!terminalRuntimeSessionId || terminalRuntimeGeneration === null || !this.runtime.canSendInput()) return
    if (!this.view.isPresented()) return
    const canonicalSize = this.runtime.currentCanonicalSize()
    if (canonicalSize?.cols === cols && canonicalSize.rows === rows && this.resizeDispatch.kind === 'idle') return
    const proposal: PendingResize = {
      cols,
      rows,
      startEpoch: this.startEpoch,
      terminalRuntimeSessionId,
      terminalRuntimeGeneration,
    }
    if (this.resizeDispatch.kind === 'committing') {
      this.resizeDispatch = { ...this.resizeDispatch, next: proposal }
      return
    }
    this.scheduleResize(proposal)
  }

  private scheduleResize(proposal: PendingResize): void {
    const alreadyScheduled = this.resizeDispatch.kind === 'scheduled'
    this.resizeDispatch = { kind: 'scheduled', proposal }
    if (alreadyScheduled) return
    queueMicrotask(() => {
      this.flushResize()
    })
  }

  private cancelResizeDispatch(): void {
    this.resizeDispatch = { kind: 'idle' }
  }

  private queueOutput(data: string, checkpoint: RenderedOutputCheckpoint): void {
    if (!this.view.currentTerminal()) return
    this.pendingOutput.push({ data, checkpoint })
    if (!this.view.isPresented()) return
    if (this.outputFlushFrame !== null) return
    this.outputFlushFrame = requestAnimationFrame(() => {
      this.outputFlushFrame = null
      this.flushOutput()
    })
  }

  private flushOutput(binding: TerminalRuntimeBinding | null = this.runtime.currentRuntimeBinding()): void {
    if (this.outputFlushFrame !== null) {
      cancelScheduledAnimationFrame(this.outputFlushFrame)
      this.outputFlushFrame = null
    }
    if (!this.pendingOutput.length) return
    const pendingOutput = this.pendingOutput
    this.pendingOutput = []
    if (!binding) return
    const currentOutput = pendingOutput.filter((entry) => sameRenderedOutputBinding(entry.checkpoint, binding))
    if (!currentOutput.length) return
    const output = currentOutput.map((entry) => entry.data).join('')
    const checkpoint = latestRenderedOutputCheckpoint(
      currentOutput.map((entry) => entry.checkpoint),
      binding,
    )
    const term = this.view.currentTerminal()
    if (!term || !checkpoint) return
    void this.enqueueRenderAppend(term, output, checkpoint).catch((error) => {
      this.recoverFromRenderFailure(term, error)
    })
  }

  private clearPendingOutput(): void {
    if (this.outputFlushFrame !== null) {
      cancelScheduledAnimationFrame(this.outputFlushFrame)
      this.outputFlushFrame = null
    }
    this.pendingOutput = []
    this.clearRenderQueue()
  }

  private enqueueRenderReplace(
    term: XTermTerminal,
    data: string,
    checkpoint: RenderedOutputCheckpoint,
  ): Promise<boolean> {
    const renderQueue = this.renderQueue
    if (!renderQueue || this.view.currentTerminal() !== term) return Promise.resolve(false)
    this.clearPendingOutput()
    return renderQueue.replace(data, checkpoint)
  }

  private enqueueRenderAppend(
    term: XTermTerminal,
    data: string,
    checkpoint: RenderedOutputCheckpoint,
  ): Promise<boolean> {
    const renderQueue = this.renderQueue
    if (!renderQueue || this.view.currentTerminal() !== term) return Promise.resolve(false)
    return renderQueue.append(data, checkpoint)
  }

  private clearRenderQueue(): void {
    this.renderQueue?.clear()
  }

  private recoverFromRenderFailure(term: XTermTerminal, error: unknown): void {
    if (this.disposed || this.view.currentTerminal() !== term) return
    terminalLog.warn('terminal output render failed; rebuilding from the authoritative snapshot', {
      terminalRuntimeSessionId: this.runtime.currentTerminalRuntimeSessionId(),
      error,
    })
    this.replaceActiveView(undefined, { preserveTransientState: true })
  }

  private isOutputAlreadyRendered(event: TerminalOutputEvent): boolean {
    const checkpoint = this.renderedOutputCheckpoint
    if (!checkpoint || !sameRenderedOutputBinding(checkpoint, event)) return false
    return event.seq <= checkpoint.seq
  }

  private isCheckpointRendered(checkpoint: RenderedOutputCheckpoint): boolean {
    const current = this.renderedOutputCheckpoint
    if (!current || !sameRenderedOutputBinding(current, checkpoint)) return false
    return checkpoint.seq <= current.seq
  }

  private markOutputRendered(checkpoint: RenderedOutputCheckpoint): void {
    const binding = this.runtime.currentRuntimeBinding()
    if (!binding || !sameRenderedOutputBinding(binding, checkpoint)) return
    const current = this.renderedOutputCheckpoint
    if (!current || !sameRenderedOutputBinding(current, checkpoint)) {
      this.renderedOutputCheckpoint = normalizeRenderedOutputCheckpoint(checkpoint)
    } else if (checkpoint.seq > current.seq) {
      this.renderedOutputCheckpoint = normalizeRenderedOutputCheckpoint(checkpoint)
    }
  }

  private checkpointFromOutputEvent(event: TerminalOutputEvent): RenderedOutputCheckpoint {
    return {
      terminalRuntimeSessionId: event.terminalRuntimeSessionId,
      terminalRuntimeGeneration: event.terminalRuntimeGeneration,
      seq: event.seq,
    }
  }

  private destroyActiveView(options?: { preserveTransientState?: boolean }): boolean {
    this.presentationAbortController?.abort()
    this.presentationAbortController = null
    this.cancelResizeDispatch()
    this.clearPendingOutput()
    if (this.pendingInputWrite && !this.isCurrentInputBinding(this.pendingInputWrite.binding)) {
      this.pendingInputWrite = null
    }
    this.startEpoch += 1
    const transientChanged = options?.preserveTransientState ? false : this.runtime.resetTransientState()
    this.renderQueue = null
    this.view.destroyTerminal()
    return transientChanged
  }

  private replaceActiveView(
    preparedAttempt?: TerminalRuntimeAttemptToken,
    options?: { preserveTransientState?: boolean },
  ): boolean {
    const focusRequest = this.view.takeFocusRequestForRebuild()
    const transientChanged = this.destroyActiveView(options)
    if (!this.view.isConnected() || !this.shouldStartAttachedSession()) {
      focusRequest?.onSettled?.()
      return transientChanged
    }
    if (focusRequest) this.view.focus(focusRequest)
    this.start(preparedAttempt)
    return transientChanged
  }

  private suspendActiveViewForAuthoritativeRecovery(): void {
    const focusRequest = this.view.takeFocusRequestForRebuild()
    this.destroyActiveView({ preserveTransientState: true })
    if (focusRequest && this.view.isConnected()) this.view.focus(focusRequest)
    else focusRequest?.onSettled?.()
  }

  private isCurrentStart(epoch: number, term: XTermTerminal): boolean {
    return !this.disposed && this.startEpoch === epoch && this.view.currentTerminal() === term
  }

  private isCurrentStartEpoch(epoch: number): boolean {
    return !this.disposed && this.startEpoch === epoch
  }

  private updateProgress(state: number, value: number): void {
    if (this.runtime.setProgress(state, value)) this.notify('snapshot')
  }

  private find(term: string, direction: 'next' | 'previous', incremental: boolean): TerminalSearchResult {
    if (!term) {
      this.clearSearch()
      return EMPTY_SEARCH_RESULT
    }
    const found = this.view.find(term, direction, incremental)
    if (!found) this.setSearchResult(EMPTY_SEARCH_RESULT)
    return this.runtime.currentSearchResult() ?? { ...EMPTY_SEARCH_RESULT, found }
  }

  private updateSearchResult(event: ISearchResultChangeEvent): void {
    this.setSearchResult({
      resultIndex: event.resultIndex,
      resultCount: event.resultCount,
      found: event.resultCount > 0,
    })
  }

  private setSearchResult(result: TerminalSearchResult | null): void {
    if (this.runtime.setSearchResult(result)) this.notify('snapshot')
  }

  private openExternalLink(uri: string): void {
    if (!isHttpExternalUrl(uri)) return
    void openExternalUrl(uri).catch((err: unknown) => {
      toast.error(err instanceof Error ? err.message : String(err))
    })
  }
}

async function requestTerminalResizeOutcome(
  proposal: PendingResize,
): Promise<{ result: TerminalResizeResult; error: unknown }> {
  const { terminalRuntimeSessionId, terminalRuntimeGeneration, cols, rows } = proposal
  try {
    const result = await terminalClient.resize({ terminalRuntimeSessionId, terminalRuntimeGeneration, cols, rows })
    return { result, error: null }
  } catch (error) {
    return { result: { ok: false, message: 'error.unavailable' }, error }
  }
}

function cancelScheduledAnimationFrame(frame: number): void {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
  else clearTimeout(frame)
}

function sameResizeProposal(a: PendingResize, b: PendingResize): boolean {
  return a.cols === b.cols && a.rows === b.rows && a.startEpoch === b.startEpoch && sameRenderedOutputBinding(a, b)
}

function sameAttempt(a: TerminalRuntimeAttemptToken, b: TerminalRuntimeAttemptToken): boolean {
  return a.attemptId === b.attemptId && a.operation === b.operation
}

function isHttpExternalUrl(value: string): boolean {
  try {
    if (value.length > 4096 || /[\0-\x1f\x7f]/.test(value)) return false
    const parsed = new URL(value)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

class StartCancelledError extends Error {
  constructor() {
    super('start cancelled')
  }
}
