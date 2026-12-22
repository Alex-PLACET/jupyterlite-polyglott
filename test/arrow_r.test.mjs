import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setup,
  importValue,
  exportValue,
  recoverSnapshots
} from '../src/arrow_r.ts';

// The generated R is executed in a real xeus-r kernel by the browser suite;
// these checks keep code generation and argument validation deterministic.
test('R adapter generates R for every Arrow kind and rejects bad arguments', () => {
  const code = setup();
  assert.match(code, /RecordBatchFileWriter\$create/);
  assert.match(code, /RecordBatchFileReader\$create/);
  assert.match(code, /BufferOutputStream\$create/);
  assert.match(code, /writeBin/);
  assert.match(code, /\.polyglott_arrow\$empty_array/);
  const imported = importValue('result', 'a.arrow', 'table');
  assert.match(imported, /assign\("result"/);
  assert.match(imported, /\.polyglott_arrow\$read\("a\.arrow", "table"\)/);
  const exported = exportValue('tbl', '.polyglott-x.arrow');
  assert.match(exported, /\.polyglott_arrow\$export\("tbl"/);
  const recovery = recoverSnapshots(['11111111-1111-1111-1111-111111111111']);
  assert.match(recovery, /list\.files/);
  assert.throws(() => importValue('', 'a.arrow', 'table'));
  assert.throws(() => importValue('x', 'a.arrow', 'chunked_array'));
});
