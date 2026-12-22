/**
 * Arrow IPC code generation for the Python (xeus-python) child kernel.
 *
 * The orchestrator runs `setup()` once per child kernel, then `importValue()`
 * before the user code and one `exportValue()` per exported variable. The
 * snippets share helpers defined by `setup()` (all named with a
 * `_polyglott_arrow_` prefix), so `setup()` must run first.
 *
 * Files use the uncompressed Arrow IPC file format. The kind travels through
 * the orchestrator, not the file: schema metadata is written and returned
 * exactly as the value carries it. An array becomes a one-column (`data`)
 * single-batch file, a record batch a single-batch file and a table one batch
 * per chunk.
 */

export type ArrowKind = 'array' | 'record_batch' | 'table';

const KINDS: readonly ArrowKind[] = ['array', 'record_batch', 'table'];

/**
 * Python string literal for `value`: JSON string syntax is valid Python
 * source, which keeps quotes, newlines and non-ASCII names intact.
 */
function pyString(value: string, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`polyglott arrow: empty ${what}`);
  }
  return JSON.stringify(value);
}

function pyKind(kind: string): string {
  if (!KINDS.includes(kind as ArrowKind)) {
    throw new TypeError(
      `polyglott arrow: unsupported kind ${JSON.stringify(
        kind
      )}, expected one of ${KINDS.join(', ')}`
    );
  }
  return JSON.stringify(kind);
}

const SETUP = `import os as _polyglott_arrow_os
try:
    import pyarrow as _polyglott_arrow_pa, pyarrow.ipc as _polyglott_arrow_ipc
except ImportError as exc:
    raise ImportError('polyglott arrow: pyarrow is required for Arrow transfers in this kernel') from exc

_POLYGLOTT_ARROW_MARKER = '__POLYGLOTT_ARROW_KIND__:'
# Captured at setup: the marker must survive a user rebinding print.
_POLYGLOTT_ARROW_SAY = print


def _polyglott_arrow_write(path, schema, batches):
    """Write one uncompressed Arrow IPC file, leaving schema metadata alone."""
    directory = _polyglott_arrow_os.path.dirname(_polyglott_arrow_os.path.abspath(path))
    if not _polyglott_arrow_os.path.isdir(directory):
        raise FileNotFoundError(f'polyglott arrow: directory {directory!r} for {path!r} does not exist')
    batches = list(batches)
    if not batches:
        # An empty table has no chunks; keep one empty batch so the file still
        # carries its schema for strict readers.
        batches = [_polyglott_arrow_pa.RecordBatch.from_arrays(
            [_polyglott_arrow_pa.array([], type=field.type) for field in schema], schema=schema
        )]
    try:
        # A Python file object keeps the write inside the kernel's own I/O path,
        # which is what Emscripten-backed kernels reliably support.
        with open(path, 'wb') as stream, _polyglott_arrow_ipc.new_file(
            stream, schema, options=_polyglott_arrow_ipc.IpcWriteOptions(compression=None)
        ) as writer:
            for batch in batches:
                writer.write_batch(batch)
    except BaseException:
        try:
            _polyglott_arrow_os.unlink(path)
        except OSError:
            pass
        raise


def _polyglott_arrow_read(path, kind):
    """Read an Arrow IPC file back as the Arrow value described by kind."""
    if not _polyglott_arrow_os.path.isfile(path):
        raise FileNotFoundError(f'polyglott arrow: no Arrow IPC file at {path!r}')
    # Python-level file objects work on every kernel filesystem, including the
    # Emscripten-backed one, so reads never need native path I/O.
    with open(path, 'rb') as stream:
        try:
            reader = _polyglott_arrow_ipc.open_file(stream)
        except Exception as exc:
            raise ValueError(f'polyglott arrow: cannot read Arrow IPC file {path!r}: {exc}') from exc
        count = reader.num_record_batches
        if kind == 'array':
            schema = reader.schema
            if len(schema) != 1:
                raise ValueError(f'polyglott arrow: Arrow IPC file {path!r} must hold exactly one column for an array, found {len(schema)}')
            if count > 1:
                raise ValueError(f'polyglott arrow: Arrow IPC file {path!r} holds {count} record batches, import it as a table')
            if count == 0:
                return _polyglott_arrow_pa.array([], type=schema.field(0).type)
            return reader.get_batch(0).column(0)
        if kind == 'record_batch':
            if count > 1:
                raise ValueError(f'polyglott arrow: Arrow IPC file {path!r} holds {count} record batches, but a record batch must be at most one')
            if count == 0:
                schema = reader.schema
                return _polyglott_arrow_pa.RecordBatch.from_arrays(
                    [_polyglott_arrow_pa.array([], type=field.type) for field in schema], schema=schema
                )
            return reader.get_batch(0)
        return reader.read_all()


def _polyglott_arrow_export(name, path):
    """Write a kernel global as uncompressed Arrow IPC, print its kind marker."""
    try:
        value = globals()[name]
    except KeyError:
        raise NameError(f'polyglott arrow: {name} is not defined in the kernel namespace') from None
    if isinstance(value, _polyglott_arrow_pa.Table):
        kind = 'table'
        batches = value.to_batches()
        if len(batches) > 1 and any(isinstance(t, _polyglott_arrow_pa.DictionaryType) for t in value.schema.types):
            # IPC files hold one dictionary per field, so per-chunk dictionaries
            # must be unified before the chunks can be written as batches.
            value = value.unify_dictionaries()
            batches = value.to_batches()
        schema = value.schema
    elif isinstance(value, _polyglott_arrow_pa.RecordBatch):
        kind, schema, batches = 'record_batch', value.schema, [value]
    elif isinstance(value, _polyglott_arrow_pa.ChunkedArray):
        raise TypeError(f'polyglott arrow: {name} is a ChunkedArray, use .combine_chunks() for an array or wrap it in a Table')
    elif isinstance(value, _polyglott_arrow_pa.Array):
        kind = 'array'
        schema = _polyglott_arrow_pa.schema([_polyglott_arrow_pa.field('data', value.type)])
        batches = [_polyglott_arrow_pa.RecordBatch.from_arrays([value], schema=schema)]
    else:
        raise TypeError(f'polyglott arrow: cannot export {name} of type {type(value).__name__}, expected pyarrow.Array, pyarrow.RecordBatch or pyarrow.Table')
    _polyglott_arrow_write(path, schema, batches)
    _POLYGLOTT_ARROW_SAY(_POLYGLOTT_ARROW_MARKER + kind)
`;

/** Python that installs the adapter helpers; run once per child kernel. */
export function setup(): string {
  return SETUP;
}
/**
 * Python that removes Arrow snapshots left by crashed or closed sessions.
 * `liveSessions` are the session ids currently held with Web Locks; files from
 * any other session are stale and safe to delete.
 */
export function recoverSnapshots(liveSessions: string[]): string {
  return `import os as _polyglott_recovery_os
import re as _polyglott_recovery_re
_polyglott_recovery_live = set(${JSON.stringify(liveSessions)})
_polyglott_recovery_pattern = _polyglott_recovery_re.compile(
    r'^\\.polyglott-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-.*\\.arrow$'
)
for _polyglott_recovery_name in _polyglott_recovery_os.listdir('.'):
    _polyglott_recovery_match = _polyglott_recovery_pattern.match(_polyglott_recovery_name)
    if _polyglott_recovery_match and _polyglott_recovery_match.group(1) not in _polyglott_recovery_live:
        try:
            _polyglott_recovery_os.remove(_polyglott_recovery_name)
        except FileNotFoundError:
            pass`;
}

/** Python that reads `path` into the kernel global `name` as `kind`. */
export function importValue(
  name: string,
  path: string,
  kind: ArrowKind
): string {
  return `globals()[${pyString(name, 'variable name')}] = _polyglott_arrow_read(${pyString(
    path,
    'file path'
  )}, ${pyKind(kind)})`;
}

/**
 * Python that writes the kernel global `name` to `path` and prints
 * `__POLYGLOTT_ARROW_KIND__:<kind>` once the file is in place.
 */
export function exportValue(name: string, path: string): string {
  return `_polyglott_arrow_export(${pyString(name, 'variable name')}, ${pyString(
    path,
    'file path'
  )})`;
}
