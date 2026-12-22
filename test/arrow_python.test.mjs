import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup, importValue, exportValue } from '../src/arrow_python.ts';

const dir = mkdtempSync(join(tmpdir(), 'polyglott-arrow-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

const META = "{b'owner': b'polyglott', b'polyglott.kind': b'user'}";

const program = [
  setup(),
  'import pyarrow as pa, pyarrow.ipc as ipc',
  `metadata = ${META}`,
  'array = pa.array([1, None, 3], type=pa.int16())',
  `batch = pa.record_batch([pa.array([1.5, 2.5])], names=['f'], metadata=metadata)`,
  `table = pa.table({'n': pa.chunked_array([[1, 2], [3]]), 's': ['a', 'b', 'c']}, metadata=metadata)`,
  exportValue('array', join(dir, 'array.arrow')),
  exportValue('batch', join(dir, 'batch.arrow')),
  exportValue('table', join(dir, 'table.arrow')),
  importValue('array_in', join(dir, 'array.arrow'), 'array'),
  importValue('batch_in', join(dir, 'batch.arrow'), 'record_batch'),
  importValue('table_in', join(dir, 'table.arrow'), 'table'),
  // returned values, types, metadata and chunking must survive the transfer
  'assert isinstance(array_in, pa.Array) and array_in.type == pa.int16(), array_in',
  'assert array_in.to_pylist() == [1, None, 3]',
  'assert isinstance(batch_in, pa.RecordBatch) and batch_in.equals(batch), batch_in',
  'assert isinstance(table_in, pa.Table) and table_in.equals(table), table_in',
  'assert table_in.column(0).num_chunks == 2, table_in.column(0).num_chunks',
  `assert ipc.open_file(${JSON.stringify(join(dir, 'array.arrow'))}).schema.metadata is None`,
  `assert ipc.open_file(${JSON.stringify(join(dir, 'batch.arrow'))}).schema.metadata == metadata`,
  `assert ipc.open_file(${JSON.stringify(join(dir, 'table.arrow'))}).schema.metadata == metadata`,
  "print('roundtrip ok')"
].join('\n');

const run = spawnSync('python3', ['-c', program], {
  encoding: 'utf8',
  env: { ...process.env, PYTHONPATH: process.env.PYTHONPATH ?? '' }
});

const pyarrowMissing = /ModuleNotFoundError: No module named 'pyarrow'/.test(
  run.stderr ?? ''
);

test(
  'generated Python round-trips array, record batch and table with pyarrow',
  {
    skip:
      pyarrowMissing &&
      'pyarrow not importable; set PYTHONPATH to a site-packages with pyarrow'
  },
  () => {
    assert.equal(run.status, 0, run.stderr);
    const markers = run.stdout
      .split('\n')
      .filter(line => line.startsWith('__POLYGLOTT_ARROW_KIND__:'));
    assert.deepEqual(markers, [
      '__POLYGLOTT_ARROW_KIND__:array',
      '__POLYGLOTT_ARROW_KIND__:record_batch',
      '__POLYGLOTT_ARROW_KIND__:table'
    ]);
    assert.match(run.stdout, /roundtrip ok/);
  }
);
