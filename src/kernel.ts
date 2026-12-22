// Copyright (c) JupyterLite Contributors
// Distributed under the terms of the Modified BSD License.

import { KernelMessage } from '@jupyterlab/services';
import { IKernel } from '@jupyterlite/services';
import { IKernelSpecs } from '@jupyterlite/services';
import { PromiseDelegate, UUID } from '@lumino/coreutils';

import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';

import { replace_code_in_msg } from './message_utils';
import * as arrowPython from './arrow_python';
import * as arrowCpp from './arrow_cpp';
import * as arrowR from './arrow_r';

type ArrowKind = 'array' | 'record_batch' | 'table';

interface IArrowStep {
  parent: KernelMessage.IExecuteRequestMsg;
  visible: boolean;
  quiet: boolean;
  count: number;
  output: string;
  reply?: KernelMessage.IExecuteReplyMsg;
  idle: boolean;
  timer?: number;
  timedOut?: boolean;
  done: PromiseDelegate<KernelMessage.IExecuteReplyMsg>;
}

interface IArrowTransfer {
  path: string;
  kind: ArrowKind;
}

interface IExecution {
  count: number;
  reply: boolean;
  idle: boolean;
  parent: KernelMessage.IExecuteRequestMsg;
}

interface IArrowImport {
  name: string;
  source: string;
  target: string;
}

interface IParsedCode {
  kernelName?: string;
  body: string;
  offset: number;
  imports: IArrowImport[];
  exports: string[];
  listSource?: string;
  invalid?: string;
}

interface ICompletion {
  offset: number;
  replied: boolean;
  done: PromiseDelegate<void>;
}

type CommInfoContent = KernelMessage.ICommInfoReplyMsg['content'];
type CommInfoOk = Extract<CommInfoContent, { status: 'ok' }>;

interface ICommInfo {
  expected: Set<string>;
  replies: Map<string, CommInfoOk>;
  handled: Set<string>;
  done: PromiseDelegate<void>;
}

interface ICompleteness {
  replied: boolean;
  done: PromiseDelegate<void>;
}

interface ILockLease {
  release: () => void;
}

interface IArrowAdapter {
  setup(): string;
  initialize?(): string;
  recoverSnapshots(liveSessions: string[]): string;
  cleanup(paths: string[]): string;
  importValue(name: string, path: string, kind: ArrowKind): string;
  importReuse?(name: string, path: string, kind: ArrowKind): string;
  exportValue(name: string, path: string): string;
  usesDeclarationReuse: boolean;
  kindCheckName?: string;
}

function makeAdapter(
  module: {
    setup(): string;
    initialize?(): string;
    recoverSnapshots(liveSessions: string[]): string;
    importValue(
      name: string,
      path: string,
      kind: ArrowKind,
      declare?: boolean
    ): string;
    exportValue(name: string, path: string): string;
  },
  family: 'python' | 'cpp' | 'r'
): IArrowAdapter {
  return {
    setup: () => module.setup(),
    initialize: module.initialize ? () => module.initialize!() : undefined,
    recoverSnapshots: live => module.recoverSnapshots(live),
    cleanup: paths =>
      family === 'python'
        ? `import os as _polyglott_cleanup_os
for _polyglott_cleanup_path in ${JSON.stringify(paths)}:
    try:
        _polyglott_cleanup_os.remove(_polyglott_cleanup_path)
    except FileNotFoundError:
        pass`
        : family === 'r'
          ? arrowR.removeSnapshots(paths)
          : `#include <cerrno>
#include <cstdio>
#include <stdexcept>
for (const char* path : {${paths.map(path => JSON.stringify(path)).join(', ')}}) {
  if (std::remove(path) != 0 && errno != ENOENT)
    throw std::runtime_error("Could not remove Arrow snapshot");
}`,
    importValue: (name, path, kind) =>
      module.importValue(name, path, kind, true),
    importReuse:
      family === 'cpp'
        ? (name, path, kind) => module.importValue(name, path, kind, false)
        : undefined,
    exportValue: (name, path) => module.exportValue(name, path),
    usesDeclarationReuse: family === 'cpp',
    kindCheckName: family === 'cpp' ? 'C++' : undefined
  };
}

const ARROW_ADAPTERS: { [kernelName: string]: IArrowAdapter } = {
  xpython: makeAdapter(arrowPython, 'python'),
  'xeus-python': makeAdapter(arrowPython, 'python'),
  xcpp17: makeAdapter(arrowCpp, 'cpp'),
  xcpp20: makeAdapter(arrowCpp, 'cpp'),
  xcpp23: makeAdapter(arrowCpp, 'cpp'),
  'xeus-cpp': makeAdapter(arrowCpp, 'cpp'),
  xr: makeAdapter(arrowR, 'r'),
  'xeus-r': makeAdapter(arrowR, 'r')
};

function arrowAdapter(kernelName: string): IArrowAdapter | undefined {
  return ARROW_ADAPTERS[kernelName];
}

function isArrowKernel(kernelName: string): boolean {
  return arrowAdapter(kernelName) !== undefined;
}

// a map from kernel-name (string)
// to kernel-info-response
// we use this to determine which CodeMirror language extension to use for a given kernel
export const kernelInfos: { [key: string]: KernelMessage.IInfoReply } = {};

async function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export class PolyglottKernel implements IKernel {
  constructor(options: IKernel.IOptions, kernelspecs: IKernelSpecs) {
    this.kernelSpecs = kernelspecs;
    console.log('Creating kernel with options', options);
    const { id, name, location, sendMessage } = options;
    this._id = id;
    this._name = name;
    this._location = location;
    this._sendMessage = sendMessage;
  }

  /**
   * Get the kernel id
   */
  get id(): string {
    return this._id;
  }

  /**
   * Get the name of the kernel
   */
  get name(): string {
    return this._name;
  }

  /**
   * The location in the virtual filesystem from which the kernel was started.
   */
  get location(): string {
    return this._location;
  }

  get ready(): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Return whether the kernel is disposed.
   */
  get isDisposed(): boolean {
    return this._isDisposed;
  }

  /**
   * A signal emitted when the kernel is disposed.
   */
  get disposed(): ISignal<this, void> {
    return this._disposed;
  }

  /**
   * Dispose the kernel.
   */
  dispose(): void {
    if (this.isDisposed) {
      return;
    }
    this._isDisposed = true;
    this._disposed.emit(void 0);
    const activeParents = Array.from(this._arrowActiveParents);
    const parent =
      activeParents.at(-1) ??
      this._lastArrowParent ??
      Array.from(this._executions.values()).at(-1)?.parent;
    const cleanupParent = parent;
    const kernels = Array.from(this.startedKernels.entries());
    const waiters = Array.from(this._arrowLockWaiters);
    this._arrowLockWaiters.clear();
    for (const waiter of waiters) {
      waiter.abort(
        new Error(
          'Polyglott kernel was disposed while waiting for an Arrow transfer'
        )
      );
    }
    void (async () => {
      const running = Array.from(this._arrowActiveRuns);
      if (running.length) {
        await Promise.race([
          Promise.allSettled(running),
          delay(5000).then(() => {
            throw new Error('Arrow transfers did not stop after disposal');
          })
        ]);
      }
      const pendingFiles = Array.from(this._arrowFiles);
      if (cleanupParent && pendingFiles.length) {
        const available = kernels.find(
          ([name, kernel]) => !kernel.isDisposed && isArrowKernel(name)
        );
        if (available) {
          const [name, kernel] = available;
          await Promise.race([
            this._cleanupArrowFiles(kernel, name, cleanupParent, pendingFiles),
            delay(5000).then(() => {
              throw new Error('Arrow session cleanup timed out');
            })
          ]);
        } else {
          console.warn('Arrow session cleanup failed: no live child kernel');
        }
      }
    })()
      .catch(error => console.warn('Arrow session cleanup failed:', error))
      .finally(() => {
        this._releaseArrowSession?.();
        this._releaseArrowSession = undefined;
        this._arrowSessionPromise = undefined;
        for (const release of Array.from(this._arrowLockReleases)) {
          release();
        }
        for (const [, kernel] of kernels) {
          if (!kernel.isDisposed) {
            kernel.dispose();
          }
        }
      });
  }
  /**
   * Send an `error` message to the client.
   *
   * @param parentHeader The parent header.
   * @param content The error content.
   */
  protected publishExecuteError(
    content: KernelMessage.IErrorMsg['content'],
    parentHeader:
      | KernelMessage.IHeader<KernelMessage.MessageType>
      | undefined = undefined
  ): void {
    const parentHeaderValue = parentHeader ?? this._parentHeader;
    const message = KernelMessage.createMessage<KernelMessage.IErrorMsg>({
      channel: 'iopub',
      msgType: 'error',
      // TODO: better handle this
      session: parentHeaderValue?.session ?? '',
      parentHeader: parentHeaderValue,
      content
    });
    this._sendMessage(message);
  }

  private _send_status(
    parent: KernelMessage.IMessage,
    status: 'idle' | 'busy'
  ): void {
    const message = KernelMessage.createMessage<KernelMessage.IStatusMsg>({
      msgType: 'status',
      session: parent.header.session,
      parentHeader: parent.header,
      channel: 'iopub',
      content: {
        execution_state: status
      }
    });
    this._sendMessage(message);
  }

  // each kernel gets a sendMessage function that it can use to send messages back to the server.
  // this method is given to the "sub-kernels" to send messages back to the server.
  // we intercept these messages here and then forward them to the server, but we could also do some processing here if needed.
  private _sendMessageDispatch(
    msg: KernelMessage.IMessage,
    kernelName: string
  ): void {
    // when the kernel asks to create a comm, we store the comm id to kernel name association in the commIdToKernelName map, so we can forward comm messages to the correct kernel
    if (msg.header.msg_type === 'comm_open') {
      const commOpenMsg = msg as KernelMessage.ICommOpenMsg;
      const commId = commOpenMsg.content.comm_id;
      this.commIdToKernelName.set(commId, kernelName);
      console.log(`Registered comm_id ${commId} for kernel ${kernelName}`);
    } else if (msg.header.msg_type === 'kernel_info_reply') {
      const kernelInfoReplyMsg = msg as KernelMessage.IInfoReplyMsg;
      const content = kernelInfoReplyMsg.content as KernelMessage.IInfoReply;
      console.log(
        'Received kernel_info_reply from kernel',
        kernelName,
        'with content',
        content
      );
      kernelInfos[kernelName] = content;
    }
    const parentId = (msg.parent_header as KernelMessage.IHeader | undefined)
      ?.msg_id;
    if (msg.header.msg_type === 'is_complete_reply' && parentId) {
      const pending = this._completenessRequests.get(parentId);
      if (!pending) {
        return;
      }
      pending.replied = true;
      pending.done.resolve();
      this._sendMessage(msg);
      return;
    }
    if (msg.header.msg_type === 'complete_reply' && parentId) {
      const completion = this._completions.get(parentId);
      if (completion) {
        const reply = msg as KernelMessage.ICompleteReplyMsg;
        if (reply.content.status === 'ok') {
          reply.content = {
            ...reply.content,
            cursor_start: reply.content.cursor_start + completion.offset,
            cursor_end: reply.content.cursor_end + completion.offset
          } as KernelMessage.ICompleteReplyMsg['content'];
        }
        completion.replied = true;
        this._sendMessage(reply);
        completion.done.resolve();
        this._completions.delete(parentId);
      }
      return;
    } else if (msg.header.msg_type === 'comm_info_reply' && parentId) {
      const request = this._commInfoRequests.get(parentId);
      if (request) {
        const reply = msg as KernelMessage.ICommInfoReplyMsg;
        request.handled.add(kernelName);
        if (reply.content.status === 'ok') {
          request.replies.set(kernelName, reply.content);
        }
        if (
          request.expected.has(kernelName) &&
          Array.from(request.expected).every(name => request.handled.has(name))
        ) {
          request.done.resolve();
        }
      }
      return;
    }
    const step = parentId ? this._arrowSteps.get(parentId) : undefined;
    if (step) {
      if (KernelMessage.isExecuteReplyMsg(msg)) {
        step.reply = this._normaliseExecutionCount(msg, step.count);
      } else if (KernelMessage.isStatusMsg(msg)) {
        if (msg.content.execution_state === 'idle') {
          step.idle = true;
        }
      } else if (!step.visible && KernelMessage.isStreamMsg(msg)) {
        step.output += msg.content.text;
      } else if (
        step.visible ||
        (!step.quiet && KernelMessage.isErrorMsg(msg))
      ) {
        this._sendMessage(
          this._normaliseExecutionCount(
            { ...msg, parent_header: step.parent.header },
            step.count
          )
        );
      }
      if (step.reply && step.idle) {
        step.done.resolve(step.reply);
      } else if ((step.reply || step.idle) && step.timer === undefined) {
        // Long-running cells have no deadline; only incomplete completion does.
        step.timer = window.setTimeout(() => {
          step.timedOut = true;
          step.done.reject(
            new Error(
              `Child kernel ${kernelName} did not complete its execution reply`
            )
          );
        }, 30000);
      }
      return;
    }

    const execution = parentId ? this._executions.get(parentId) : undefined;
    if (execution) {
      if (KernelMessage.isExecuteReplyMsg(msg)) {
        execution.reply = true;
      } else if (
        KernelMessage.isStatusMsg(msg) &&
        msg.content.execution_state === 'idle'
      ) {
        execution.idle = true;
      }
      msg = this._normaliseExecutionCount(msg, execution.count);
      if (execution.reply && execution.idle && parentId) {
        this._executions.delete(parentId);
      }
    }

    console.log(
      `Kernel ${kernelName} sending message ${msg.header.msg_type} with content`,
      msg.content
    );
    this._sendMessage(msg);
  }

  private _normaliseExecutionCount<T extends KernelMessage.IMessage>(
    message: T,
    count: number
  ): T {
    if (
      KernelMessage.isExecuteInputMsg(message) ||
      KernelMessage.isExecuteResultMsg(message) ||
      KernelMessage.isExecuteReplyMsg(message)
    ) {
      return {
        ...message,
        content: { ...message.content, execution_count: count }
      } as T;
    }
    return message;
  }

  private _resolveKernelName(name: string): string {
    if (this.kernelSpecs.factories.has(name)) {
      return name;
    }
    const aliases: { [key: string]: string } = {
      'xeus-python': 'xpython',
      'xeus-cpp': 'xcpp17',
      'xeus-r': 'xr'
    };
    return aliases[name] ?? name;
  }

  // helper to get the kernel from name
  protected async getKernelByName(
    kernelName: string
  ): Promise<IKernel | undefined> {
    kernelName = this._resolveKernelName(kernelName);
    if (!this.startedKernels.has(kernelName)) {
      if (!this.kernelSpecs.factories.has(kernelName)) {
        console.warn(
          `kernel ${kernelName} not found, available kernels are:`,
          Array.from(this.kernelSpecs.factories.keys())
        );
        return undefined;
      }

      const factory = this.kernelSpecs.factories.get(kernelName)!;
      const sendMessage = (msg: KernelMessage.IMessage) =>
        this._sendMessageDispatch(msg, kernelName);

      const options = {
        id: `${kernelName}-1`,
        name: kernelName,
        location: this._location,
        sendMessage: sendMessage
      };
      console.log('Creating kernel with options', options);
      const kernel = await factory(options);

      // request a kernel_info from the kernel so it can send us the info reply which we use to determine which CodeMirror language extension to use for this kernel
      const kernelInfoRequestMsg =
        KernelMessage.createMessage<KernelMessage.IInfoRequestMsg>({
          msgType: 'kernel_info_request',
          channel: 'shell',
          session: this._parentHeader?.session ?? '',
          parentHeader: this._parentHeader,
          content: {}
        });

      console.log('Created kernel !!!! waiting for it to be ready', kernel);
      try {
        await this._watchKernel(kernel, () => kernel.ready);
      } catch (error) {
        if (!kernel.isDisposed) {
          kernel.dispose();
        }
        throw error;
      }

      console.log(
        'Kernel is ready, sending kernel_info_request message to kernel',
        kernelName,
        kernelInfoRequestMsg
      );
      kernel.handleMessage(kernelInfoRequestMsg);

      console.log('Created kernel', kernel);
      this.startedKernels.set(kernelName, kernel);
      kernel.disposed.connect(() => {
        if (this.startedKernels.get(kernelName) === kernel) {
          this.startedKernels.delete(kernelName);
          this._arrowInitialized.delete(kernelName);
          for (const key of this._arrowDeclarationImports.keys()) {
            if (key.startsWith(`${kernelName}:`)) {
              this._arrowDeclarationImports.delete(key);
            }
          }
        }
      });
      return kernel;
    } else {
      return this.startedKernels.get(kernelName);
    }
  }

  private _parseCode(code: string): IParsedCode {
    const lines = code.split('\n');
    const magic = lines[0].trim().match(/^%%kernel\s+(\S+)/);
    if (!magic) {
      return { body: code, offset: 0, imports: [], exports: [] };
    }
    const imports: IArrowImport[] = [];
    const exports: string[] = [];
    let invalid: string | undefined;
    let listSource: string | undefined;
    let lineIndex = 1;
    while (lineIndex < lines.length) {
      const line = lines[lineIndex].trim();
      if (!line) {
        lineIndex++;
        continue;
      }
      const imported = line.match(
        /^%import\s+([A-Za-z_]\w*)\s+from\s+([A-Za-z0-9_-]+)(?:\s+as\s+([A-Za-z_]\w*))?\s*$/
      );
      const exported = line.match(/^%export\s+([A-Za-z_]\w*)\s*$/);
      if (imported) {
        imports.push({
          name: imported[1],
          source: imported[2],
          target: imported[3] ?? imported[1]
        });
      } else if (exported) {
        exports.push(exported[1]);
      } else {
        const listed = line.match(/^%exports\s+from\s+([A-Za-z0-9_-]+)\s*$/);
        if (listed) {
          if (imports.length || exports.length) {
            invalid = line;
          } else {
            listSource = listed[1];
            lineIndex++;
          }
          break;
        }
        if (/^%(?:import|export|exports)\b/.test(line)) {
          invalid = line;
        }
        break;
      }
      lineIndex++;
    }
    const body = lines.slice(lineIndex).join('\n');
    return {
      kernelName: magic[1],
      body,
      offset: code.length - body.length,
      imports,
      exports,
      listSource,
      invalid
    };
  }

  private _stripHeader(
    msg: KernelMessage.IMessage,
    parsed: IParsedCode
  ): KernelMessage.IMessage {
    const content = msg.content as { cursor_pos?: number };
    if (typeof content.cursor_pos === 'number') {
      return {
        ...msg,
        content: {
          ...msg.content,
          code: parsed.body,
          cursor_pos: Math.max(0, content.cursor_pos - parsed.offset)
        }
      } as KernelMessage.IMessage;
    }
    return replace_code_in_msg(msg, parsed.body);
  }

  private async _watchKernel<T>(
    kernel: IKernel,
    run: () => Promise<T>,
    cleanup = false
  ): Promise<T> {
    const stopped = new PromiseDelegate<never>();
    const onChildDisposed = () =>
      stopped.reject(
        new Error(`Child kernel ${kernel.name} stopped during execution`)
      );
    const onParentDisposed = () =>
      stopped.reject(
        new Error('Polyglott kernel was disposed during execution')
      );
    // Xeus exposes its worker at runtime but IKernel does not expose worker failures.
    const worker = (kernel as IKernel & { worker?: Worker }).worker;
    const onWorkerError = () => {
      stopped.reject(new Error(`Child kernel ${kernel.name} worker failed`));
      if (!kernel.isDisposed) {
        kernel.dispose();
      }
    };
    kernel.disposed.connect(onChildDisposed);
    worker?.addEventListener('error', onWorkerError);
    worker?.addEventListener('messageerror', onWorkerError);
    if (!cleanup) {
      this.disposed.connect(onParentDisposed);
    }
    try {
      if (kernel.isDisposed) {
        throw new Error(`Child kernel ${kernel.name} stopped during execution`);
      }
      if (!cleanup && this.isDisposed) {
        throw new Error('Polyglott kernel was disposed during execution');
      }
      return await Promise.race([Promise.resolve().then(run), stopped.promise]);
    } finally {
      kernel.disposed.disconnect(onChildDisposed);
      worker?.removeEventListener('error', onWorkerError);
      worker?.removeEventListener('messageerror', onWorkerError);
      if (!cleanup) {
        this.disposed.disconnect(onParentDisposed);
      }
    }
  }

  private async _runArrowStep(
    kernel: IKernel,
    parent: KernelMessage.IExecuteRequestMsg,
    code: string,
    visible: boolean,
    cleanup = false
  ): Promise<{ reply: KernelMessage.IExecuteReplyMsg; output: string }> {
    const request =
      KernelMessage.createMessage<KernelMessage.IExecuteRequestMsg>({
        msgType: 'execute_request',
        channel: 'shell',
        session: parent.header.session,
        parentHeader: parent.header,
        content: visible
          ? { ...parent.content, code }
          : {
              code,
              silent: false,
              store_history: false,
              allow_stdin: false,
              stop_on_error: true,
              user_expressions: {}
            }
      });
    const step: IArrowStep = {
      parent,
      visible,
      quiet: cleanup,
      count:
        this._executions.get(parent.header.msg_id)?.count ??
        this._executionCount,
      output: '',
      idle: false,
      done: new PromiseDelegate<KernelMessage.IExecuteReplyMsg>()
    };
    this._arrowSteps.set(request.header.msg_id, step);
    try {
      const reply = await this._watchKernel(
        kernel,
        () =>
          Promise.all([kernel.handleMessage(request), step.done.promise]).then(
            ([, result]) => result
          ),
        cleanup
      );
      return { reply, output: step.output };
    } catch (error) {
      if (step.timedOut && !kernel.isDisposed) {
        kernel.dispose();
      }
      throw error;
    } finally {
      clearTimeout(step.timer);
      this._arrowSteps.delete(request.header.msg_id);
    }
  }

  private _sendStream(
    parent: KernelMessage.IMessage,
    text: string,
    name: 'stdout' | 'stderr' = 'stderr'
  ): void {
    this._sendMessage(
      KernelMessage.createMessage<KernelMessage.IStreamMsg>({
        msgType: 'stream',
        channel: 'iopub',
        session: parent.header.session,
        parentHeader: parent.header,
        content: { name, text }
      })
    );
  }

  private _ensureArrowSession(): Promise<void> {
    if (!this._arrowSessionPromise) {
      this._arrowSessionPromise = this._registerArrowSession().catch(error => {
        this._arrowSessionPromise = undefined;
        throw error;
      });
    }
    return this._arrowSessionPromise;
  }

  private _ensureArrowRecovery(
    kernel: IKernel,
    kernelName: string,
    parent: KernelMessage.IExecuteRequestMsg
  ): Promise<void> {
    if (!this._arrowRecoveryPromise) {
      this._arrowRecoveryPromise = this._recoverStaleSnapshots(
        kernel,
        kernelName,
        parent
      ).catch(error => {
        this._arrowRecoveryPromise = undefined;
        throw error;
      });
    }
    return this._arrowRecoveryPromise;
  }

  private async _registerArrowSession(): Promise<void> {
    const locks = globalThis.navigator?.locks;
    if (!locks) {
      throw new Error(
        'Arrow transfers need the Web Locks API in this browser context'
      );
    }
    const held = new PromiseDelegate<void>();
    const lifetime = new PromiseDelegate<void>();
    const pending = locks
      .request(
        `polyglott-arrow-session:${this._arrowSessionId}`,
        { mode: 'exclusive' },
        () => {
          held.resolve();
          return lifetime.promise;
        }
      )
      .catch(error => held.reject(error));
    await held.promise;
    this._releaseArrowSession = () => {
      lifetime.resolve();
      void pending;
    };
  }

  private async _recoverStaleSnapshots(
    kernel: IKernel,
    kernelName: string,
    parent: KernelMessage.IExecuteRequestMsg
  ): Promise<void> {
    const locks = globalThis.navigator?.locks;
    if (!locks) {
      throw new Error(
        'Arrow transfers need the Web Locks API in this browser context'
      );
    }
    const snapshot = await locks.query();
    const liveSessions = (snapshot.held ?? [])
      .map(lock => lock.name?.match(/^polyglott-arrow-session:(.+)$/)?.[1])
      .filter((session): session is string => Boolean(session));
    const adapter = arrowAdapter(kernelName);
    if (!adapter) {
      throw new Error(`Arrow directives are not supported by ${kernelName}`);
    }
    const code = adapter.recoverSnapshots(liveSessions);
    const result = await this._runArrowStep(kernel, parent, code, false, true);
    if (result.reply.content.status !== 'ok') {
      throw new Error('Could not scan for stale Arrow snapshots');
    }
  }

  private async _cleanupArrowFiles(
    kernel: IKernel,
    kernelName: string,
    parent: KernelMessage.IExecuteRequestMsg,
    paths: string[]
  ): Promise<{ failed: string[] }> {
    const failed: string[] = [];
    if (!paths.length || kernel.isDisposed) {
      failed.push(...paths);
      return { failed };
    }
    const code = this._cleanupCode(kernelName, paths);
    try {
      const result = await this._runArrowStep(
        kernel,
        parent,
        code,
        false,
        true
      );
      if (result.reply.content.status !== 'ok') {
        throw new Error('Child kernel could not remove Arrow snapshots');
      }
      for (const path of paths) {
        this._arrowFiles.delete(path);
      }
    } catch (error) {
      failed.push(...paths);
      console.warn('Arrow snapshot cleanup failed:', error);
    }
    return { failed };
  }

  private _sendExecuteReply(
    parent: KernelMessage.IExecuteRequestMsg,
    content: Omit<KernelMessage.IExecuteReplyMsg['content'], 'execution_count'>
  ): void {
    const id = parent.header.msg_id;
    if (this._repliedExecutions.has(id)) {
      return;
    }
    this._repliedExecutions.add(id);
    this._sendMessage(
      KernelMessage.createMessage<KernelMessage.IExecuteReplyMsg>({
        msgType: 'execute_reply',
        channel: 'shell',
        session: parent.header.session,
        parentHeader: parent.header,
        content: {
          ...content,
          execution_count:
            this._executions.get(id)?.count ?? this._executionCount
        } as KernelMessage.IExecuteReplyMsg['content']
      })
    );
  }

  private _arrowError(
    parent: KernelMessage.IExecuteRequestMsg,
    message: string,
    name = 'ArrowTransferError'
  ): void {
    if (this._repliedExecutions.has(parent.header.msg_id)) {
      return;
    }
    const error = {
      ename: name,
      evalue: message,
      traceback: [] as string[]
    };
    this.publishExecuteError(error, parent.header);
    this._sendExecuteReply(parent, { status: 'error', ...error });
  }

  private async _executeArrow(
    parent: KernelMessage.IExecuteRequestMsg,
    kernelName: string,
    kernel: IKernel,
    code: string,
    imports: { name: string; source: string; target: string }[],
    exports: string[]
  ): Promise<void> {
    if (!isArrowKernel(kernelName)) {
      this._arrowError(
        parent,
        `Arrow directives are not supported by ${kernelName}`
      );
      return;
    }

    let lock: ILockLease;
    try {
      lock = await this._acquireKernelLock(kernelName);
    } catch (error) {
      this._arrowError(
        parent,
        error instanceof Error ? error.message : String(error)
      );
      return;
    }
    if (this.isDisposed) {
      lock.release();
      this._arrowError(
        parent,
        'Polyglott kernel was disposed during Arrow execution'
      );
      return;
    }
    try {
      await this._executeArrowLocked(
        parent,
        kernelName,
        kernel,
        code,
        imports,
        exports
      );
    } finally {
      lock.release();
    }
  }

  private async _acquireKernelLock(kernelName: string): Promise<ILockLease> {
    const locks = globalThis.navigator?.locks;
    if (!locks) {
      throw new Error(
        'Arrow transfers need the Web Locks API in this browser context'
      );
    }
    const ready = new PromiseDelegate<void>();
    const lifetime = new PromiseDelegate<void>();
    const waiter = new AbortController();
    this._arrowLockWaiters.add(waiter);
    if (this.isDisposed) {
      waiter.abort(new Error('Polyglott kernel was disposed'));
    }
    const pending = locks
      .request(
        `polyglott-arrow:${this._id}:${kernelName}`,
        { mode: 'exclusive', signal: waiter.signal },
        () => {
          ready.resolve();
          return lifetime.promise;
        }
      )
      .catch(error => ready.reject(error))
      .finally(() => this._arrowLockWaiters.delete(waiter));
    await ready.promise;
    const release = () => {
      this._arrowLockReleases.delete(release);
      lifetime.resolve();
      void pending;
    };
    this._arrowLockReleases.add(release);
    return { release };
  }

  private async _executeArrowLocked(
    parent: KernelMessage.IExecuteRequestMsg,
    kernelName: string,
    kernel: IKernel,
    code: string,
    imports: { name: string; source: string; target: string }[],
    exports: string[]
  ): Promise<void> {
    this._lastArrowParent = parent;
    this._arrowActiveParents.add(parent);
    const running = this._runArrowLocked(
      parent,
      kernelName,
      kernel,
      code,
      imports,
      exports
    );
    this._arrowActiveRuns.add(running);
    try {
      await running;
    } finally {
      this._arrowActiveRuns.delete(running);
      this._arrowActiveParents.delete(parent);
    }
  }

  private _cleanupCode(kernelName: string, paths: string[]): string {
    return arrowAdapter(kernelName)!.cleanup(paths);
  }

  private async _runArrowLocked(
    parent: KernelMessage.IExecuteRequestMsg,
    kernelName: string,
    kernel: IKernel,
    code: string,
    imports: { name: string; source: string; target: string }[],
    exports: string[]
  ): Promise<void> {
    const adapter = arrowAdapter(kernelName)!;
    const staged = new Map<string, IArrowTransfer>();
    const allocated: string[] = [];
    let committed = false;
    const run = async (source: string, visible = false) => {
      const result = await this._runArrowStep(kernel, parent, source, visible);
      if (result.reply.content.status !== 'ok') {
        this._sendExecuteReply(parent, result.reply.content);
        return undefined;
      }
      return result;
    };

    try {
      if (!this._arrowInitialized.has(kernelName)) {
        if (!(await run(adapter.setup()))) {
          return;
        }
        if (adapter.initialize && !(await run(adapter.initialize()))) {
          return;
        }
        this._arrowInitialized.add(kernelName);
      }
      await this._ensureArrowSession();
      await this._ensureArrowRecovery(kernel, kernelName, parent);

      for (const item of imports) {
        const source = this._resolveKernelName(item.source);
        const transfer = this._arrowTransfers.get(`${source}:${item.name}`);
        if (!transfer) {
          const available = Array.from(this._arrowTransfers.keys())
            .filter(key => key.startsWith(`${source}:`))
            .map(key => key.slice(source.length + 1))
            .sort();
          this._arrowError(
            parent,
            `No Arrow export named ${item.name} from ${item.source}. ${
              available.length
                ? `Available exports from ${item.source}: ${available.join(', ')}.`
                : `No variables are currently exported from ${item.source}.`
            }`
          );
          return;
        }
        if (adapter.usesDeclarationReuse) {
          const key = `${kernelName}:${item.target}`;
          const previous = this._arrowDeclarationImports.get(key);
          if (previous && previous !== transfer.kind) {
            this._arrowError(
              parent,
              `Cannot reimport ${item.target} with a different Arrow kind into ${
                adapter.kindCheckName ?? kernelName
              }`
            );
            return;
          }
          const imported = await run(
            (previous ? adapter.importReuse! : adapter.importValue)(
              item.target,
              transfer.path,
              transfer.kind
            )
          );
          if (!imported) {
            return;
          }
          this._arrowDeclarationImports.set(key, transfer.kind);
        } else if (
          !(await run(
            adapter.importValue(item.target, transfer.path, transfer.kind)
          ))
        ) {
          return;
        }
      }

      const execution = await run(code, true);
      if (!execution) {
        return;
      }
      if (execution.reply.content.status !== 'ok') {
        this._sendExecuteReply(parent, execution.reply.content);
        return;
      }

      for (const name of exports) {
        const safeKernel = kernelName.replace(/[^A-Za-z0-9_-]/g, '_');
        const path = `.polyglott-${this._arrowSessionId}-${safeKernel}-${name}-${++this._arrowSequence}.arrow`;
        this._arrowFiles.add(path);
        allocated.push(path);
        const result = await run(adapter.exportValue(name, path));
        if (!result) {
          return;
        }
        const match = result.output.match(
          /^__POLYGLOTT_ARROW_KIND__:(array|record_batch|table)\s*$/m
        );
        if (!match) {
          this._arrowError(
            parent,
            `Could not determine Arrow kind for ${name}`
          );
          return;
        }
        staged.set(`${kernelName}:${name}`, {
          path,
          kind: match[1] as ArrowKind
        });
      }

      const superseded: string[] = [];
      for (const [key, transfer] of staged) {
        const previous = this._arrowTransfers.get(key);
        if (previous) {
          superseded.push(previous.path);
        }
        this._arrowTransfers.set(key, transfer);
      }
      const published = new Set(
        Array.from(staged.values(), transfer => transfer.path)
      );
      superseded.push(...allocated.filter(path => !published.has(path)));
      committed = true;
      const cleanup = await this._cleanupArrowFiles(
        kernel,
        kernelName,
        parent,
        superseded
      );
      if (cleanup.failed.length) {
        this._sendStream(
          parent,
          `Could not remove superseded Arrow snapshots: ${cleanup.failed.join(', ')}\n`
        );
      }
      if (!this.isDisposed) {
        this._sendExecuteReply(parent, execution.reply.content);
      }
    } catch (error) {
      if (!this._repliedExecutions.has(parent.header.msg_id)) {
        this._arrowError(
          parent,
          error instanceof Error ? error.message : String(error)
        );
      }
    } finally {
      if (!committed && allocated.length) {
        const cleanup = await this._cleanupArrowFiles(
          kernel,
          kernelName,
          parent,
          allocated
        );
        if (cleanup.failed.length) {
          for (const key of this._arrowDeclarationImports.keys()) {
            if (key.startsWith(`${kernelName}:`)) {
              this._arrowDeclarationImports.delete(key);
            }
          }
          if (!this.isDisposed) {
            this._sendStream(
              parent,
              `Could not remove staged Arrow snapshots: ${cleanup.failed.join(', ')}\n`
            );
          }
        }
      }
    }
  }

  private async _execute(msg: KernelMessage.IMessage): Promise<void> {
    const executeMsg = msg as KernelMessage.IExecuteRequestMsg;

    this._parentHeader = executeMsg.header;

    const content =
      executeMsg.content as KernelMessage.IExecuteRequestMsg['content'];

    const storeHistory = !content.silent && content.store_history !== false;
    if (storeHistory) {
      this._executionCount++;
      this._history.push([0, 0, content.code]);
      console.log('Execution count incremented to', this._executionCount);
    }
    const executionCount = this._executionCount;
    const code = content.code;
    const parsed = this._parseCode(code);
    const requestedKernelName = parsed.kernelName;
    // Kept by reference: the map entry is dropped once reply and idle arrive.
    const forwarded: IExecution = {
      count: executionCount,
      reply: false,
      idle: false,
      parent: executeMsg
    };
    this._executions.set(executeMsg.header.msg_id, forwarded);
    if (!requestedKernelName) {
      const availableKernels = Array.from(
        this.kernelSpecs.factories.keys()
      ).join(', ');
      this._arrowError(
        executeMsg,
        `No magic found in first line of code, expected  %%kernel <KERNEL_NAME>, but got: ${code.split('\n')[0].trim()} \nAvailable kernels are: ${availableKernels}`,
        'InvalidMagic'
      );
      return;
    }
    const kernelName = this._resolveKernelName(requestedKernelName);
    let kernel: IKernel | undefined;
    try {
      kernel = await this.getKernelByName(kernelName);
    } catch (error) {
      this._arrowError(
        executeMsg,
        error instanceof Error ? error.message : String(error),
        'KernelStartupError'
      );
      return;
    }
    if (!kernel) {
      const availableKernels = Array.from(
        this.kernelSpecs.factories.keys()
      ).join(', ');
      this._arrowError(
        executeMsg,
        `Kernel ${kernelName} not found, available kernels are: ${availableKernels}`,
        'KernelNotFound'
      );
      return;
    }
    if (parsed.invalid) {
      this._arrowError(
        executeMsg,
        `Invalid Arrow directive: ${parsed.invalid}`
      );
      return;
    }
    const imports = parsed.imports;
    const exports = parsed.exports;
    if (parsed.listSource) {
      if (parsed.body.trim()) {
        this._arrowError(
          executeMsg,
          'Put %exports from on a cell by itself without code after it'
        );
        return;
      }
      const source = this._resolveKernelName(parsed.listSource);
      const available = Array.from(this._arrowTransfers.keys())
        .filter(key => key.startsWith(`${source}:`))
        .map(key => key.slice(source.length + 1))
        .sort();
      const text = available.length
        ? `Available exports from ${parsed.listSource}: ${available.join(', ')}\n`
        : `No variables are currently exported from ${parsed.listSource}.\n`;
      this._sendStream(executeMsg, text, 'stdout');
      this._sendExecuteReply(executeMsg, { status: 'ok' });
      return;
    }
    if (imports.length || exports.length) {
      try {
        await this._executeArrow(
          executeMsg,
          kernelName,
          kernel,
          parsed.body,
          imports,
          exports
        );
      } finally {
        this._executions.delete(executeMsg.header.msg_id);
      }
      return;
    }

    console.log(`Forwarding code to kernel ${kernelName}`, parsed.body);
    const newMsg = this._stripHeader(msg, parsed);
    try {
      await kernel.handleMessage(newMsg);
      if (!forwarded.reply) {
        this._arrowError(
          executeMsg,
          `Child kernel ${kernelName} finished without an execution reply`,
          'KernelExecutionError'
        );
      }
    } catch (error) {
      if (!forwarded.reply) {
        this._arrowError(
          executeMsg,
          error instanceof Error ? error.message : String(error),
          'KernelExecutionError'
        );
      }
    } finally {
      this._executions.delete(executeMsg.header.msg_id);
    }
  }

  private async _kernelInfo(parent: KernelMessage.IMessage): Promise<void> {
    // const content_raw = {
    //     implementation: 'polyglott',
    //     implementation_version: '0.1.0',
    //     language_info: {
    //         name: 'polyglott',
    //         version: '0.1.0',
    //         mimetype: 'text/x-polyglott',
    //         file_extension: '.pg',
    //     },
    //     banner: 'Polyglott Kernel',
    // }
    // const content = content_raw as KernelMessage.IInfoReplyMsg['content'];

    const content: KernelMessage.IInfoReplyMsg['content'] = {
      implementation: 'polyglott',
      implementation_version: '0.1.0',
      language_info: {
        name: 'polyglott',
        version: '0.1.0',
        mimetype: 'application/x-polyglott',
        file_extension: '.pg'
      },
      banner: 'Polyglott Kernel',
      protocol_version: '5.3',
      help_links: [],
      status: 'ok'
    };

    const message = KernelMessage.createMessage<KernelMessage.IInfoReplyMsg>({
      msgType: 'kernel_info_reply',
      channel: 'shell',
      session: parent.header.session,
      parentHeader:
        parent.header as KernelMessage.IHeader<'kernel_info_request'>,
      content
    });

    this._sendMessage(message);
  }

  private async _isComplete(msg: KernelMessage.IMessage): Promise<void> {
    const code = (msg as KernelMessage.IIsCompleteRequestMsg).content.code;
    const parsed = this._parseCode(code);
    const reply_msg =
      KernelMessage.createMessage<KernelMessage.IIsCompleteReplyMsg>({
        msgType: 'is_complete_reply',
        channel: 'shell',
        session: msg.header.session,
        parentHeader:
          msg.header as KernelMessage.IHeader<'is_complete_request'>,
        content: { status: 'invalid' }
      });
    if (!parsed.kernelName || parsed.invalid) {
      this._sendMessage(reply_msg);
      return;
    }
    if (parsed.listSource) {
      reply_msg.content = parsed.body.trim()
        ? { status: 'invalid' }
        : { status: 'complete' };
      this._sendMessage(reply_msg);
      return;
    }
    if (parsed.body.trim().length === 0) {
      reply_msg.content = { status: 'complete' };
      this._sendMessage(reply_msg);
      return;
    }
    const pending: ICompleteness = {
      replied: false,
      done: new PromiseDelegate<void>()
    };
    this._completenessRequests.set(msg.header.msg_id, pending);
    const timer = window.setTimeout(() => pending.done.resolve(), 5000);
    try {
      const kernel = await this.getKernelByName(parsed.kernelName);
      if (kernel) {
        await kernel.handleMessage(this._stripHeader(msg, parsed));
        await pending.done.promise;
      }
    } catch {
      // The fallback below tells JupyterLab the cell is not complete.
    } finally {
      clearTimeout(timer);
      this._completenessRequests.delete(msg.header.msg_id);
    }
    if (!pending.replied) {
      this._sendMessage(reply_msg);
    }
  }

  private async _complete(msg: KernelMessage.IMessage): Promise<void> {
    const code = (msg as KernelMessage.ICompleteRequestMsg).content.code;
    const cursor_pos = (msg as KernelMessage.ICompleteRequestMsg).content
      .cursor_pos;
    const parsed = this._parseCode(code);
    const kernelName = parsed.kernelName;
    const reply_content: KernelMessage.ICompleteReplyMsg['content'] = {
      status: 'ok',
      matches: [],
      cursor_start: cursor_pos,
      cursor_end: cursor_pos,
      metadata: {}
    };
    const reply_msg =
      KernelMessage.createMessage<KernelMessage.ICompleteReplyMsg>({
        msgType: 'complete_reply',
        channel: 'shell',
        session: msg.header.session,
        parentHeader: msg.header as KernelMessage.IHeader<'complete_request'>,
        content: reply_content
      });
    if (!kernelName || parsed.invalid) {
      this._sendMessage(reply_msg);
      return;
    }
    if (parsed.listSource) {
      this._sendMessage(reply_msg);
      return;
    }

    const kernel = await this.getKernelByName(kernelName);
    if (!kernel) {
      this._sendMessage(reply_msg);
      return;
    }
    const newMsg = this._stripHeader(msg, parsed);
    const completion: ICompletion = {
      offset: parsed.offset,
      done: new PromiseDelegate<void>(),
      replied: false
    };
    this._completions.set(msg.header.msg_id, completion);
    const timer = window.setTimeout(() => {
      if (this._completions.delete(msg.header.msg_id)) {
        completion.done.resolve();
      }
    }, 5000);
    try {
      await kernel.handleMessage(newMsg);
      await completion.done.promise;
    } catch {
      this._completions.delete(msg.header.msg_id);
    } finally {
      clearTimeout(timer);
      this._completions.delete(msg.header.msg_id);
    }
    if (!completion.replied) {
      this._sendMessage(reply_msg);
    }
  }
  async commMsg(msg: KernelMessage.ICommMsgMsg): Promise<void> {
    console.log('Received comm_msg', msg);
    const commId = msg.content.comm_id;
    const kernelName = this.commIdToKernelName.get(commId);
    if (!kernelName) {
      console.warn(`Received comm_msg for unknown comm_id ${commId}`);
      return;
    }
    const kernel = await this.getKernelByName(kernelName);
    if (!kernel) {
      console.warn(`Received comm_msg for unknown kernel ${kernelName}`);
      return;
    }
    await kernel.handleMessage(msg);
  }
  async commInfo(msg: KernelMessage.ICommInfoRequestMsg): Promise<void> {
    const expected = new Set<string>();
    for (const [name, kernel] of this.startedKernels) {
      if (!kernel.isDisposed) {
        expected.add(name);
      }
    }
    if (expected.size === 0) {
      this._sendMessage(
        KernelMessage.createMessage<KernelMessage.ICommInfoReplyMsg>({
          msgType: 'comm_info_reply',
          channel: 'shell',
          session: msg.header.session,
          parentHeader:
            msg.header as KernelMessage.IHeader<'comm_info_request'>,
          content: { comms: {}, status: 'ok' }
        })
      );
      return;
    }
    const request: ICommInfo = {
      expected,
      replies: new Map(),
      handled: new Set(),
      done: new PromiseDelegate<void>()
    };
    this._commInfoRequests.set(msg.header.msg_id, request);
    try {
      await Promise.all(
        Array.from(this.startedKernels.entries()).map(
          async ([name, kernel]) => {
            if (expected.has(name)) {
              await kernel.handleMessage(msg);
            }
          }
        )
      );
      await Promise.race([request.done.promise, delay(5000)]);
    } finally {
      this._commInfoRequests.delete(msg.header.msg_id);
    }
    const comms: CommInfoOk['comms'] = {};
    for (const reply of request.replies.values()) {
      Object.assign(comms, reply.comms);
    }
    this._sendMessage(
      KernelMessage.createMessage<KernelMessage.ICommInfoReplyMsg>({
        msgType: 'comm_info_reply',
        channel: 'shell',
        session: msg.header.session,
        parentHeader: msg.header as KernelMessage.IHeader<'comm_info_request'>,
        content: { comms, status: 'ok' }
      })
    );
  }

  // async history(msg: KernelMessage.IHistoryRequestMsg): Promise<void> {
  // }

  async inspect(msg: KernelMessage.IInspectRequestMsg): Promise<void> {
    const parsed = this._parseCode(msg.content.code);
    const makeErrorReply = (ename: string, errorMsg: string): void => {
      this._sendMessage(
        KernelMessage.createMessage<KernelMessage.IInspectReplyMsg>({
          msgType: 'inspect_reply',
          channel: 'shell',
          session: msg.header.session,
          parentHeader: msg.header as KernelMessage.IHeader<'inspect_request'>,
          content: {
            status: 'error',
            ename,
            evalue: errorMsg,
            traceback: []
          }
        })
      );
    };
    if (!parsed.kernelName) {
      makeErrorReply(
        'InvalidMagic',
        `No magic found in first line of code, expected  %%kernel <KERNEL_NAME>, but got: ${msg.content.code.split('\n')[0].trim()}`
      );
      return;
    }
    if (parsed.invalid) {
      makeErrorReply(
        'InvalidArrowDirective',
        `Invalid Arrow directive: ${parsed.invalid}`
      );
      return;
    }
    if (parsed.listSource) {
      if (parsed.body.trim()) {
        makeErrorReply(
          'InvalidArrowDirective',
          '%exports from must be the only content of its cell'
        );
        return;
      }
      this._sendMessage(
        KernelMessage.createMessage<KernelMessage.IInspectReplyMsg>({
          msgType: 'inspect_reply',
          channel: 'shell',
          session: msg.header.session,
          parentHeader: msg.header as KernelMessage.IHeader<'inspect_request'>,
          content: { status: 'ok', found: false, data: {}, metadata: {} }
        })
      );
      return;
    }
    if (!parsed.body.trim()) {
      makeErrorReply(
        'NoCode',
        'No code after the kernel magic or Arrow directives'
      );
      return;
    }
    const kernel = await this.getKernelByName(parsed.kernelName);
    if (!kernel) {
      makeErrorReply('KernelNotFound', `Kernel ${parsed.kernelName} not found`);
      return;
    }
    await kernel.handleMessage(this._stripHeader(msg, parsed));
  }

  async commOpen(msg: KernelMessage.ICommOpenMsg): Promise<void> {
    console.log('Received comm_open', msg);
    const commId = msg.content.comm_id;
    console.log(`Received comm_open with comm_id ${commId}`);
  }

  async commClose(msg: KernelMessage.ICommCloseMsg): Promise<void> {
    console.log('Received comm_close', msg);
    const commId = msg.content.comm_id;
    console.log(`Received comm_close with comm_id ${commId}`);
    this.commIdToKernelName.delete(commId);
  }

  async handleMessage(msg: KernelMessage.IMessage): Promise<void> {
    this._send_status(msg, 'busy');

    //this._parent = msg;

    const msgType = msg.header.msg_type;
    switch (msgType) {
      case 'kernel_info_request':
        await this._kernelInfo(msg);
        break;
      case 'execute_request':
        try {
          await this._execute(msg);
        } finally {
          this._repliedExecutions.delete(msg.header.msg_id);
          this._executions.delete(msg.header.msg_id);
        }
        break;
      // case 'input_reply':
      //     this.inputReply(msg.content as KernelMessage.IInputReplyMsg['content']);
      //     break;
      case 'inspect_request':
        await this.inspect(msg as KernelMessage.IInspectRequestMsg);
        break;
      case 'is_complete_request':
        await this._isComplete(msg);
        break;
      case 'complete_request':
        await this._complete(msg);
        break;
      // case 'history_request':
      //     await this._historyRequest(msg);
      //     break;
      case 'comm_open':
        await this.commOpen(msg as KernelMessage.ICommOpenMsg);
        break;
      case 'comm_msg':
        await this.commMsg(msg as KernelMessage.ICommMsgMsg);
        break;
      case 'comm_info_request':
        await this.commInfo(msg as KernelMessage.ICommInfoRequestMsg);
        break;
      case 'comm_close':
        await this.commClose(msg as KernelMessage.ICommCloseMsg);
        break;
      default:
        console.warn(`Unhandled message type: ${msgType}`);
        break;
    }

    this._send_status(msg, 'idle');
  }

  protected readonly kernelSpecs: IKernelSpecs;
  private _id: string;
  private _name: string;
  private _location: string;

  // map of already started kernels, keyed by kernel name
  protected startedKernels: Map<string, IKernel> = new Map();

  // map from com-id to kernel name, we use this to forward comm messages to the correct kernel
  private commIdToKernelName: Map<string, string> = new Map();

  private _sendMessage: IKernel.SendMessage;
  private _parentHeader:
    | KernelMessage.IHeader<KernelMessage.MessageType>
    | undefined = undefined;

  private _history: [number, number, string][] = [];
  private _executionCount = 0;
  private _arrowSessionId = UUID.uuid4();
  private _arrowSessionPromise?: Promise<void>;
  private _arrowRecoveryPromise?: Promise<void>;
  private _releaseArrowSession?: () => void;
  private _arrowSequence = 0;
  private _arrowLockWaiters = new Set<AbortController>();
  private _arrowActiveParents = new Set<KernelMessage.IExecuteRequestMsg>();
  private _arrowActiveRuns = new Set<Promise<void>>();
  private _arrowLockReleases = new Set<() => void>();
  private _arrowSteps = new Map<string, IArrowStep>();
  private _arrowInitialized = new Set<string>();
  private _arrowTransfers = new Map<string, IArrowTransfer>();
  private _arrowFiles = new Set<string>();
  private _arrowDeclarationImports = new Map<string, ArrowKind>();
  private _executions = new Map<string, IExecution>();
  private _repliedExecutions = new Set<string>();
  private _completions = new Map<string, ICompletion>();
  private _commInfoRequests = new Map<string, ICommInfo>();
  private _completenessRequests = new Map<string, ICompleteness>();
  private _lastArrowParent?: KernelMessage.IExecuteRequestMsg;
  private _isDisposed = false;
  private _disposed = new Signal<this, void>(this);

  // completion and comm requests are tracked per parent message so replies
  // cannot leak between consecutive requests

  // history (for history requests)
  // we store an array of tuples of the form [execution_count, timestamp, code]
}
