const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('typescript');
const { KernelMessage } = require('@jupyterlab/services');
const { Signal } = require('@lumino/signaling');

global.window = globalThis;

// Load the extension's TypeScript directly without adding a test framework.
require.extensions['.ts'] = (module, filename) => {
  const source = readFileSync(filename, 'utf8');
  const js = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2020
    }
  }).outputText;
  module._compile(js, filename);
};
const { PolyglottKernel } = require('../src/kernel.ts');
const { recoverSnapshots } = require('../src/arrow_python.ts');

function request(code, extra = {}) {
  return KernelMessage.createMessage({
    msgType: 'execute_request',
    channel: 'shell',
    session: 'test',
    content: {
      code,
      store_history: true,
      silent: false,
      allow_stdin: false,
      user_expressions: {},
      stop_on_error: true,
      ...extra
    }
  });
}

function fakeChild(name, handle, sendMessage = () => {}) {
  const child = {
    id: name,
    name,
    location: '',
    isDisposed: false,
    ready: Promise.resolve(),
    worker: new EventTarget(),
    async handleMessage(msg) {
      return handle(msg, child, sendMessage);
    },
    dispose() {
      if (this.isDisposed) return;
      this.isDisposed = true;
      this.disposed.emit(undefined);
    }
  };
  child.disposed = new Signal(child);
  return child;
}

for (const { partial, failure } of [
  { partial: 'idle', failure: 'dispose' },
  { partial: 'reply', failure: 'dispose' },
  { partial: 'idle', failure: 'worker' },
  { partial: 'startup', failure: 'worker' },
  { partial: 'idle', failure: 'timeout' },
  { partial: 'reply', failure: 'timeout' }
]) {
  test(`child ${failure} after ${partial} unblocks the Arrow request`, async () => {
    const sent = [];
    const factories = new Map([
      [
        'xpython',
        async options => {
          const child = {
            id: 'child',
            name: 'xpython',
            location: '',
            isDisposed: false,
            ready:
              partial === 'startup' ? new Promise(() => {}) : Promise.resolve(),
            worker: new EventTarget(),
            dispose() {
              this.isDisposed = true;
              this.disposed.emit(undefined);
            },
            handleMessage(msg) {
              if (msg.header.msg_type !== 'execute_request')
                return Promise.resolve();
              queueMicrotask(() => {
                options.sendMessage(
                  KernelMessage.createMessage({
                    msgType: partial === 'idle' ? 'status' : 'execute_reply',
                    channel: partial === 'idle' ? 'iopub' : 'shell',
                    session: msg.header.session,
                    parentHeader: msg.header,
                    content:
                      partial === 'idle'
                        ? { execution_state: 'idle' }
                        : {
                            status: 'ok',
                            execution_count: 0,
                            user_expressions: {}
                          }
                  })
                );
                if (failure === 'worker')
                  this.worker.dispatchEvent(new Event('error'));
                else if (failure === 'dispose') this.dispose();
              });
              return new Promise(() => {});
            }
          };
          child.disposed = new Signal(child);
          if (partial === 'startup') {
            setTimeout(() => child.worker.dispatchEvent(new Event('error')), 0);
          }
          return child;
        }
      ]
    ]);
    const kernel = new PolyglottKernel(
      {
        id: 'parent',
        name: 'polyglott',
        location: '',
        sendMessage: msg => sent.push(msg)
      },
      { factories }
    );
    const request = KernelMessage.createMessage({
      msgType: 'execute_request',
      channel: 'shell',
      session: 'test',
      content: {
        code: '%%kernel xpython\n%export data\ndata = 1',
        store_history: true
      }
    });
    let timeout;
    const setTimer = window.setTimeout;
    if (failure === 'timeout') {
      window.setTimeout = (callback, ms, ...args) =>
        setTimer(callback, ms === 30000 ? 1 : ms, ...args);
    }
    try {
      await Promise.race([
        kernel.handleMessage(request),
        new Promise((_, reject) => {
          timeout = setTimeout(
            () =>
              reject(new Error('Arrow execution hung after child disposal')),
            2000
          );
        })
      ]);
    } finally {
      clearTimeout(timeout);
      window.setTimeout = setTimer;
      kernel.dispose();
    }
    const reply = sent.find(msg => msg.header.msg_type === 'execute_reply');
    assert.equal(reply?.content.status, 'error');
    assert.match(
      reply?.content.evalue,
      failure === 'worker'
        ? /Child kernel xpython worker failed/
        : failure === 'timeout'
          ? /Child kernel xpython did not complete/
          : /Child kernel xpython stopped/
    );
    assert.equal(reply?.content.execution_count, 1);
    assert.ok(
      sent.some(
        msg =>
          msg.header.msg_type === 'status' &&
          msg.content.execution_state === 'idle'
      )
    );
  });
}

test('invalid magic, unknown kernels and startup failures get one terminal reply', async () => {
  for (const [code, ename, factories] of [
    ['print(1)', 'InvalidMagic', new Map()],
    ['%%kernel missing\nprint(1)', 'KernelNotFound', new Map()],
    [
      '%%kernel broken\nprint(1)',
      'KernelStartupError',
      new Map([
        [
          'broken',
          async () => {
            throw new Error('kernel unavailable');
          }
        ]
      ])
    ]
  ]) {
    const sent = [];
    const kernel = new PolyglottKernel(
      {
        id: 'p',
        name: 'polyglott',
        location: '',
        sendMessage: msg => sent.push(msg)
      },
      { factories }
    );
    const msg = request(code);
    await kernel.handleMessage(msg);
    const replies = sent.filter(
      m =>
        m.header.msg_type === 'execute_reply' &&
        m.parent_header?.msg_id === msg.header.msg_id
    );
    assert.equal(replies.length, 1, ename);
    assert.equal(replies[0].content.status, 'error');
    assert.equal(replies[0].content.ename, ename);
    assert.equal(replies[0].content.execution_count, 1);
    kernel.dispose();
  }
});

test('a forwarded cell gets exactly one reply, synthesized only if the child sends none', async () => {
  for (const { childStatus, expected, ename } of [
    { childStatus: 'ok', expected: 'ok' },
    { childStatus: 'error', expected: 'error', ename: 'ValueError' },
    { childStatus: null, expected: 'error', ename: 'KernelExecutionError' }
  ]) {
    const sent = [];
    const factories = new Map([
      [
        'xpython',
        async options =>
          fakeChild(
            'xpython',
            (msg, child, send) => {
              if (msg.header.msg_type !== 'execute_request') return;
              const reply = (msgType, channel, content) =>
                send(
                  KernelMessage.createMessage({
                    msgType,
                    channel,
                    session: msg.header.session,
                    parentHeader: msg.header,
                    content
                  })
                );
              if (childStatus) {
                reply('execute_reply', 'shell', {
                  status: childStatus,
                  ename,
                  execution_count: 7
                });
              }
              reply('status', 'iopub', { execution_state: 'idle' });
            },
            options.sendMessage
          )
      ]
    ]);
    const kernel = new PolyglottKernel(
      {
        id: 'p',
        name: 'polyglott',
        location: '',
        sendMessage: msg => sent.push(msg)
      },
      { factories }
    );
    await kernel.handleMessage(request('%%kernel xpython\nprint(1)'));
    const replies = sent.filter(m => m.header.msg_type === 'execute_reply');
    assert.equal(replies.length, 1, String(childStatus));
    assert.equal(replies[0].content.status, expected);
    assert.equal(replies[0].content.ename, ename);
    assert.equal(
      sent.filter(m => m.header.msg_type === 'error').length,
      childStatus ? 0 : 1
    );
    kernel.dispose();
  }
});

test('directive headers are stripped for completion, inspection and completeness', async () => {
  const sent = [];
  const seen = [];
  const factories = new Map([
    [
      'xpython',
      async options =>
        fakeChild(
          'xpython',
          (msg, child, send) => {
            seen.push({
              type: msg.header.msg_type,
              code: msg.content.code,
              cursor: msg.content.cursor_pos
            });
            if (msg.header.msg_type === 'is_complete_request') {
              send(
                KernelMessage.createMessage({
                  msgType: 'is_complete_reply',
                  channel: 'shell',
                  session: msg.header.session,
                  parentHeader: msg.header,
                  content: { status: 'complete' }
                })
              );
            } else if (msg.header.msg_type === 'complete_request') {
              send(
                KernelMessage.createMessage({
                  msgType: 'complete_reply',
                  channel: 'shell',
                  session: msg.header.session,
                  parentHeader: msg.header,
                  content: {
                    status: 'ok',
                    matches: ['value'],
                    cursor_start: 0,
                    cursor_end: 5,
                    metadata: {}
                  }
                })
              );
            } else if (msg.header.msg_type === 'inspect_request') {
              send(
                KernelMessage.createMessage({
                  msgType: 'inspect_reply',
                  channel: 'shell',
                  session: msg.header.session,
                  parentHeader: msg.header,
                  content: {
                    status: 'ok',
                    found: true,
                    data: { 'text/plain': 'doc' },
                    metadata: {}
                  }
                })
              );
            }
          },
          options.sendMessage
        )
    ]
  ]);
  const kernel = new PolyglottKernel(
    {
      id: 'p',
      name: 'polyglott',
      location: '',
      sendMessage: msg => sent.push(msg)
    },
    { factories }
  );
  const code =
    '%%kernel xpython\n%import data from xcpp17 as input_data\nvalue';
  const complete = KernelMessage.createMessage({
    msgType: 'complete_request',
    channel: 'shell',
    session: 'test',
    parentHeader: { msg_id: 'c', session: 'test' },
    content: { code, cursor_pos: code.length }
  });
  await kernel.handleMessage(complete);
  assert.equal(seen.at(-1).code, 'value');
  assert.equal(seen.at(-1).cursor, 5);
  const reply = sent.find(m => m.header.msg_type === 'complete_reply');
  assert.equal(reply.content.cursor_start, code.length - 5);
  assert.equal(reply.content.cursor_end, code.length - 5 + 5);

  const inspect = KernelMessage.createMessage({
    msgType: 'inspect_request',
    channel: 'shell',
    session: 'test',
    parentHeader: { msg_id: 'i', session: 'test' },
    content: { code, cursor_pos: code.length, detail_level: 0 }
  });
  await kernel.handleMessage(inspect);
  assert.equal(seen.at(-1).code, 'value');
  assert.equal(seen.at(-1).cursor, 5);

  const isComplete = KernelMessage.createMessage({
    msgType: 'is_complete_request',
    channel: 'shell',
    session: 'test',
    parentHeader: { msg_id: 'ic', session: 'test' },
    content: { code: '%%kernel xpython\n%export value\n' }
  });
  await kernel.handleMessage(isComplete);
  assert.equal(
    sent.find(m => m.header.msg_type === 'is_complete_reply').content.status,
    'complete'
  );
  kernel.dispose();
});

test('comm_info aggregates every kernel once per request without stale replies', async () => {
  const sent = [];
  const factories = new Map();
  for (const name of ['xpython', 'xcpp17']) {
    factories.set(name, async options =>
      fakeChild(
        name,
        msg => {
          if (msg.header.msg_type === 'comm_info_request') {
            options.sendMessage(
              KernelMessage.createMessage({
                msgType: 'comm_info_reply',
                channel: 'shell',
                session: msg.header.session,
                parentHeader: msg.header,
                content: {
                  status: 'ok',
                  comms: { [`${name}-comm`]: { target_name: name } }
                }
              })
            );
          }
        },
        options.sendMessage
      )
    );
  }
  const kernel = new PolyglottKernel(
    {
      id: 'p',
      name: 'polyglott',
      location: '',
      sendMessage: msg => sent.push(msg)
    },
    { factories }
  );
  for (const name of ['xpython', 'xcpp17']) {
    await kernel.handleMessage(request(`%%kernel ${name}\nx = 1`));
  }
  sent.length = 0;
  await kernel.handleMessage(
    KernelMessage.createMessage({
      msgType: 'comm_info_request',
      channel: 'shell',
      session: 'test',
      content: { target_name: undefined }
    })
  );
  const first = sent.find(m => m.header.msg_type === 'comm_info_reply').content;
  assert.deepEqual(Object.keys(first.comms).sort(), [
    'xcpp17-comm',
    'xpython-comm'
  ]);
  sent.length = 0;
  await kernel.handleMessage(
    KernelMessage.createMessage({
      msgType: 'comm_info_request',
      channel: 'shell',
      session: 'test',
      content: {}
    })
  );
  const second = sent.find(
    m => m.header.msg_type === 'comm_info_reply'
  ).content;
  assert.deepEqual(Object.keys(second.comms).sort(), [
    'xcpp17-comm',
    'xpython-comm'
  ]);
  kernel.dispose();
});

test('late completion and comm_info replies are not forwarded after their request ends', async () => {
  const sent = [];
  const pending = [];
  const factories = new Map([
    [
      'xpython',
      async options =>
        fakeChild(
          'xpython',
          msg => {
            pending.push({ msg, options });
          },
          options.sendMessage
        )
    ]
  ]);
  const kernel = new PolyglottKernel(
    {
      id: 'p',
      name: 'polyglott',
      location: '',
      sendMessage: msg => sent.push(msg)
    },
    { factories }
  );
  await kernel.handleMessage(request('%%kernel missing\nx'));
  sent.length = 0;
  const setTimer = window.setTimeout;
  window.setTimeout = (callback, ms, ...args) =>
    setTimer(callback, ms === 5000 ? 1 : ms, ...args);
  try {
    await kernel.handleMessage(
      KernelMessage.createMessage({
        msgType: 'complete_request',
        channel: 'shell',
        session: 'test',
        content: { code: '%%kernel xpython\nvalue', cursor_pos: 24 }
      })
    );
    await kernel.handleMessage(
      KernelMessage.createMessage({
        msgType: 'comm_info_request',
        channel: 'shell',
        session: 'test',
        content: {}
      })
    );
    sent.length = 0;
    for (const { msg, options } of pending) {
      const type =
        msg.header.msg_type === 'complete_request'
          ? 'complete_reply'
          : 'comm_info_reply';
      options.sendMessage(
        KernelMessage.createMessage({
          msgType: type,
          channel: 'shell',
          session: msg.header.session,
          parentHeader: msg.header,
          content:
            type === 'complete_reply'
              ? {
                  status: 'ok',
                  matches: [],
                  cursor_start: 0,
                  cursor_end: 0,
                  metadata: {}
                }
              : { status: 'ok', comms: { late: {} } }
        })
      );
    }
    await new Promise(resolve => setTimer(resolve, 20));
  } finally {
    window.setTimeout = setTimer;
    kernel.dispose();
  }
  assert.deepEqual(
    sent.filter(
      m =>
        m.header.msg_type === 'complete_reply' ||
        m.header.msg_type === 'comm_info_reply'
    ),
    []
  );
});

test('%exports lists published snapshots and missing names list alternatives', async () => {
  const sent = [];
  const steps = [];
  const factories = new Map([
    [
      'xpython',
      async options =>
        fakeChild(
          'xpython',
          (msg, child, send) => {
            if (msg.header.msg_type !== 'execute_request') return;
            steps.push(msg.content.code);
            let reply = { status: 'ok', user_expressions: {} };
            if (msg.content.code.startsWith('_polyglott_arrow_export(')) {
              send(
                KernelMessage.createMessage({
                  msgType: 'stream',
                  channel: 'iopub',
                  session: msg.header.session,
                  parentHeader: msg.header,
                  content: {
                    name: 'stdout',
                    text: '__POLYGLOTT_ARROW_KIND__:table\n'
                  }
                })
              );
            }
            if (msg.content.code.includes('\nraise RuntimeError')) {
              reply = {
                status: 'error',
                ename: 'RuntimeError',
                evalue: 'user failed',
                traceback: []
              };
            }
            return new Promise(resolve => {
              queueMicrotask(() => {
                send(
                  KernelMessage.createMessage({
                    msgType: 'execute_reply',
                    channel: 'shell',
                    session: msg.header.session,
                    parentHeader: msg.header,
                    content: {
                      ...reply,
                      execution_count: 0,
                      user_expressions: {}
                    }
                  })
                );
                send(
                  KernelMessage.createMessage({
                    msgType: 'status',
                    channel: 'iopub',
                    session: msg.header.session,
                    parentHeader: msg.header,
                    content: { execution_state: 'idle' }
                  })
                );
                resolve(undefined);
              });
            });
            void child;
          },
          options.sendMessage
        )
    ]
  ]);
  const kernel = new PolyglottKernel(
    {
      id: 'p',
      name: 'polyglott',
      location: '',
      sendMessage: msg => sent.push(msg)
    },
    { factories }
  );
  const exportCode =
    '%%kernel xpython\n%export beta\n%export alpha\nbeta = 1\nalpha = 2';
  await kernel.handleMessage(request(exportCode));
  sent.length = 0;
  await kernel.handleMessage(
    request('%%kernel xpython\n%exports from xpython')
  );
  const listing = sent.find(m => m.header.msg_type === 'stream');
  assert.match(
    listing.content.text,
    /Available exports from xpython: alpha, beta/
  );
  assert.ok(
    sent.some(
      m => m.header.msg_type === 'execute_reply' && m.content.status === 'ok'
    )
  );

  sent.length = 0;
  await kernel.handleMessage(
    request('%%kernel xpython\n%import missing from xpython\npass')
  );
  const error = sent.find(m => m.header.msg_type === 'error');
  assert.match(
    error.content.evalue,
    /No Arrow export named missing from xpython/
  );
  assert.match(
    error.content.evalue,
    /Available exports from xpython: alpha, beta/
  );

  sent.length = 0;
  await kernel.handleMessage(
    request('%%kernel xpython\n%exports from xpython\nprint(1)')
  );
  const bad = sent.find(m => m.header.msg_type === 'execute_reply');
  assert.equal(bad.content.status, 'error');
  assert.match(bad.content.evalue, /%exports from on a cell by itself/);
  kernel.dispose();
});

test('concurrent transfers for the same kernel run one at a time', async () => {
  const sent = [];
  const seen = [];
  let releaseGate;
  const gate = new Promise(resolve => (releaseGate = resolve));
  const factories = new Map([
    [
      'xpython',
      async options =>
        fakeChild(
          'xpython',
          async (msg, child, send) => {
            if (msg.header.msg_type !== 'execute_request') return;
            seen.push(msg.content.code);
            if (msg.content.code.includes('gated')) {
              await gate;
            }
            send(
              KernelMessage.createMessage({
                msgType: 'execute_reply',
                channel: 'shell',
                session: msg.header.session,
                parentHeader: msg.header,
                content: {
                  status: 'ok',
                  execution_count: 0,
                  user_expressions: {}
                }
              })
            );
            send(
              KernelMessage.createMessage({
                msgType: 'status',
                channel: 'iopub',
                session: msg.header.session,
                parentHeader: msg.header,
                content: { execution_state: 'idle' }
              })
            );
            void child;
            return Promise.resolve();
          },
          options.sendMessage
        )
    ]
  ]);
  const kernel = new PolyglottKernel(
    {
      id: 'p',
      name: 'polyglott',
      location: '',
      sendMessage: msg => sent.push(msg)
    },
    { factories }
  );
  try {
    const first = kernel.handleMessage(
      request('%%kernel xpython\n%export a\ngated = 1')
    );
    await new Promise(resolve => setTimeout(resolve, 30));
    const second = kernel.handleMessage(
      request('%%kernel xpython\n%export b\nb = 2')
    );
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(
      seen.some(code => code.includes('b = 2')),
      false,
      'second transfer must wait for the first to finish'
    );
    releaseGate();
    await Promise.all([first, second]);
    assert.equal(
      seen.some(code => code.includes('b = 2')),
      true,
      'second transfer runs after the first'
    );
  } finally {
    kernel.dispose();
  }
});

test('stale sessions are pruned while live session snapshots remain', () => {
  const dir = mkdtempSync(join(tmpdir(), 'polyglott-recovery-'));
  const live = '11111111-1111-1111-1111-111111111111';
  const dead = '22222222-2222-2222-2222-222222222222';
  try {
    for (const name of [
      `.polyglott-${live}-xpython-data-1.arrow`,
      `.polyglott-${dead}-xpython-data-2.arrow`,
      '.polyglott-not-a-session.arrow',
      'unrelated.arrow'
    ]) {
      writeFileSync(join(dir, name), 'x');
    }
    execFileSync('python3', ['-c', recoverSnapshots([live])], { cwd: dir });
    assert.equal(
      existsSync(join(dir, `.polyglott-${live}-xpython-data-1.arrow`)),
      true
    );
    assert.equal(
      existsSync(join(dir, `.polyglott-${dead}-xpython-data-2.arrow`)),
      false
    );
    assert.equal(existsSync(join(dir, '.polyglott-not-a-session.arrow')), true);
    assert.equal(existsSync(join(dir, 'unrelated.arrow')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('R cleanup failure is reported and does not claim the old snapshot was removed', async () => {
  const sent = [];
  const seen = [];
  const factories = new Map([
    [
      'xr',
      async options =>
        fakeChild(
          'xr',
          (msg, child, send) => {
            if (msg.header.msg_type === 'execute_request') {
              seen.push(msg.content.code);
              const cleanupFailure = msg.content.code.startsWith('local({');
              const reply = cleanupFailure
                ? {
                    status: 'error',
                    ename: 'RError',
                    evalue: 'polyglott arrow: could not remove Arrow snapshot',
                    traceback: [],
                    execution_count: 0,
                    user_expressions: {}
                  }
                : { status: 'ok', execution_count: 0, user_expressions: {} };
              queueMicrotask(() => {
                if (cleanupFailure) {
                  send(
                    KernelMessage.createMessage({
                      msgType: 'stream',
                      channel: 'iopub',
                      session: msg.header.session,
                      parentHeader: msg.header,
                      content: {
                        name: 'stderr',
                        text: 'polyglott arrow: could not remove Arrow snapshot\n'
                      }
                    })
                  );
                }
                send(
                  KernelMessage.createMessage({
                    msgType: 'execute_reply',
                    channel: 'shell',
                    session: msg.header.session,
                    parentHeader: msg.header,
                    content: reply
                  })
                );
                send(
                  KernelMessage.createMessage({
                    msgType: 'status',
                    channel: 'iopub',
                    session: msg.header.session,
                    parentHeader: msg.header,
                    content: { execution_state: 'idle' }
                  })
                );
              });
            }
            void child;
          },
          options.sendMessage
        )
    ]
  ]);
  const kernel = new PolyglottKernel(
    { id: 'p', name: 'polyglott', location: '', sendMessage: msg => sent.push(msg) },
    { factories }
  );
  try {
    await kernel.handleMessage(request('%%kernel xr\n%export a\na <- 1'));
    await kernel.handleMessage(request('%%kernel xr\n%export a\na <- 2'));
    assert.ok(seen.some(code => code.startsWith('local({')));
    assert.ok(
      sent.some(
        msg =>
          msg.header.msg_type === 'stream' &&
          msg.content.text.includes('Could not remove')
      )
    );
  } finally {
    kernel.dispose();
  }
});
