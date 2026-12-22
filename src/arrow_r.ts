/**
 * Arrow IPC code generation for the R (xeus-r) child kernel.
 *
 * R's arrow package uses Arrow IPC files through RecordBatchFileWriter and
 * RecordBatchFileReader. The helpers prefer in-memory buffers plus raw file
 * reads/writes through R connections: in the Emscripten kernel those
 * connections work reliably, while native file stream calls can block.
 *
 * A value is exported as an Arrow array, record batch, or table using the
 * same single-column/first-batch conventions as the Python and C++ adapters.
 * Schema metadata is preserved as the value carries it; the orchestration
 * tracks the kind separately.
 */

export type ArrowKind = 'array' | 'record_batch' | 'table';

const KINDS: readonly ArrowKind[] = ['array', 'record_batch', 'table'];

/** R double-quoted string literal; JSON strings are valid R strings. */
function rString(value: string, what: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`polyglott arrow: empty ${what}`);
  }
  return JSON.stringify(value);
}

function rKind(kind: string): string {
  if (!KINDS.includes(kind as ArrowKind)) {
    throw new TypeError(
      `polyglott arrow: unsupported kind ${JSON.stringify(
        kind
      )}, expected one of ${KINDS.join(', ')}`
    );
  }
  return JSON.stringify(kind);
}

const SETUP = `if (!requireNamespace("arrow", quietly = TRUE)) {
  stop("polyglott arrow: the R arrow package is required for Arrow transfers in this kernel")
}
.polyglott_arrow <- new.env(parent = emptyenv())
.polyglott_arrow$marker <- "__POLYGLOTT_ARROW_KIND__:"

.polyglott_arrow$ensure_parent <- function(path) {
  parent <- dirname(path)
  if (!dir.exists(parent)) {
    stop(sprintf("polyglott arrow: directory %s for %s does not exist", parent, path))
  }
}

.polyglott_arrow$write_raw <- function(path, bytes) {
  .polyglott_arrow$ensure_parent(path)
  con <- file(path, "wb")
  tryCatch(writeBin(bytes, con), finally = close(con))
}

.polyglott_arrow$read_raw <- function(path) {
  if (!file.exists(path)) {
    stop(sprintf("polyglott arrow: no Arrow IPC file at %s", path))
  }
  con <- file(path, "rb")
  on.exit(close(con), add = TRUE)
  size <- file.info(path)$size
  if (is.na(size) || size < 0) {
    stop(sprintf("polyglott arrow: cannot read size of %s", path))
  }
  readBin(con, "raw", n = size)
}

.polyglott_arrow$remove <- function(path) {
  if (file.exists(path)) {
    status <- unlink(path, force = TRUE)
    if (!identical(status, 0L) || file.exists(path)) {
      stop(sprintf("polyglott arrow: could not remove Arrow snapshot %s", path))
    }
  }
}

.polyglott_arrow$write <- function(schema, batches, path) {
  buf <- arrow::BufferOutputStream$create()
  writer <- arrow::RecordBatchFileWriter$create(buf, schema)
  tryCatch({
    for (batch in batches) {
      if (batch$num_columns > 0L) {
        writer$write_batch(batch)
      }
    }
    writer$close()
  }, error = function(e) {
    try(writer$close(), silent = TRUE)
    try(.polyglott_arrow$remove(path), silent = TRUE)
    stop(e)
  })
  .polyglott_arrow$write_raw(path, as.raw(buf$finish()))
}

.polyglott_arrow$empty_array <- function(type) {
  kind <- type$id
  if (identical(kind, arrow::Type$DICTIONARY)) {
    return(arrow::DictionaryArray$create(
      .polyglott_arrow$empty_array(type$index_type),
      .polyglott_arrow$empty_array(type$value_type)
    ))
  }
  if (identical(kind, arrow::Type$EXTENSION)) {
    return(type$WrapArray(.polyglott_arrow$empty_array(type$storage_type())))
  }
  if (identical(kind, arrow::Type$FIXED_SIZE_BINARY)) {
    return(arrow::Array$create(
      list(raw(type$byte_width())), type = type
    )$Slice(0, 0))
  }
  if (identical(kind, arrow::Type$STRUCT)) {
    fields <- type$fields()
    if (length(fields) == 0L) {
      return(arrow::Array$create(data.frame(), type = type))
    }
    columns <- lapply(fields, function(field) {
      .polyglott_arrow$empty_array(field$type)
    })
    names(columns) <- vapply(fields, function(field) field$name, "")
    batch <- do.call(
      arrow::RecordBatch$create,
      c(columns, list(schema = do.call(arrow::schema, fields)))
    )
    return(arrow:::StructArray__from_RecordBatch(batch))
  }
  if (identical(kind, arrow::Type$TIME32) || identical(kind, arrow::Type$TIME64)) {
    return(arrow::Array$create(
      structure(numeric(0), class = c("hms", "difftime"), units = "secs"),
      type = type
    ))
  }
  if (identical(kind, arrow::Type$DURATION)) {
    return(arrow::Array$create(as.difftime(numeric(0), units = "secs"), type = type))
  }
  if (identical(kind, arrow::Type$DATE32) || identical(kind, arrow::Type$DATE64)) {
    return(arrow::Array$create(as.Date(character(0)), type = type))
  }
  if (identical(kind, arrow::Type$TIMESTAMP)) {
    return(arrow::Array$create(
      as.POSIXct(character(0), tz = type$timezone()), type = type
    ))
  }
  if (identical(kind, arrow::Type$BINARY) ||
      identical(kind, arrow::Type$LARGE_BINARY) ||
      identical(kind, arrow::Type$LIST) ||
      identical(kind, arrow::Type$LARGE_LIST) ||
      identical(kind, arrow::Type$MAP) ||
      identical(kind, arrow::Type$FIXED_SIZE_LIST)) {
    return(arrow::Array$create(list(), type = type))
  }
  if (identical(kind, arrow::Type$DECIMAL128) ||
      identical(kind, arrow::Type$DECIMAL256)) {
    return(arrow::Array$create(numeric(0), type = type))
  }
  if (identical(kind, arrow::Type$STRING) ||
      identical(kind, arrow::Type$LARGE_STRING)) {
    return(arrow::Array$create(character(0), type = type))
  }
  if (identical(kind, arrow::Type$UINT8)) {
    return(arrow::Array$create(raw(0), type = type))
  }
  if (kind %in% c(arrow::Type$INT8, arrow::Type$INT16, arrow::Type$INT32,
                  arrow::Type$INT64, arrow::Type$UINT16, arrow::Type$UINT32,
                  arrow::Type$UINT64)) {
    return(arrow::Array$create(integer(0), type = type))
  }
  if (kind %in% c(arrow::Type$HALF_FLOAT, arrow::Type$FLOAT, arrow::Type$DOUBLE)) {
    return(arrow::Array$create(numeric(0), type = type))
  }
  if (identical(kind, arrow::Type$BOOL)) {
    return(arrow::Array$create(logical(0), type = type))
  }
  stop(sprintf("polyglott arrow: cannot create an empty array of type %s", type$ToString()))
}
.polyglott_arrow$empty_batch <- function(schema) {
  if (schema$num_fields == 0L) {
    return(arrow::RecordBatch$create())
  }
  arrays <- lapply(seq_len(schema$num_fields), function(i) {
    .polyglott_arrow$empty_array(schema$field(i - 1L)$type)
  })
  names(arrays) <- schema$names
  do.call(arrow::RecordBatch$create, c(arrays, list(schema = schema)))
}

.polyglott_arrow$read <- function(path, kind) {
  bytes <- .polyglott_arrow$read_raw(path)
  reader <- arrow::RecordBatchFileReader$create(arrow::BufferReader$create(bytes))
  schema <- reader$schema
  count <- reader$num_record_batches
  if (identical(kind, "array")) {
    if (schema$num_fields != 1L) {
      stop(sprintf("polyglott arrow: Arrow IPC file %s must hold exactly one column for an array, found %d", path, schema$num_fields))
    }
    if (count > 1L) {
      stop(sprintf("polyglott arrow: Arrow IPC file %s holds %d record batches, import it as a table", path, count))
    }
    if (count == 0L) {
      return(.polyglott_arrow$empty_array(schema$field(0)$type))
    }
    return(reader$get_batch(0)$column(0))
  }
  if (identical(kind, "record_batch")) {
    if (count > 1L) {
      stop(sprintf("polyglott arrow: Arrow IPC file %s holds %d record batches, but a record batch must be at most one", path, count))
    }
    if (count == 0L) {
      return(.polyglott_arrow$empty_batch(schema))
    }
    return(reader$get_batch(0))
  }
  if (count == 0L) {
    return(arrow::Table$create(schema = schema))
  }
  return(arrow::Table$create(reader))
}

.polyglott_arrow$export <- function(name, path) {
  if (!exists(name, envir = globalenv(), inherits = FALSE)) {
    stop(sprintf("polyglott arrow: %s is not defined in the kernel namespace", name))
  }
  value <- get(name, envir = globalenv(), inherits = FALSE)
  if (inherits(value, "Table")) {
    kind <- "table"
    schema <- value$schema
    reader <- arrow::as_record_batch_reader(value)
    batches <- list()
    repeat {
      batch <- reader$read_next_batch()
      if (is.null(batch)) break
      batches[[length(batches) + 1L]] <- batch
    }
    if (length(batches) == 0L && schema$num_fields > 0L) {
      batches <- list(.polyglott_arrow$empty_batch(schema))
    }
  } else if (inherits(value, "RecordBatch")) {
    kind <- "record_batch"
    schema <- value$schema
    batches <- list(value)
  } else if (inherits(value, "ChunkedArray")) {
    stop(sprintf("polyglott arrow: %s is a ChunkedArray, use its chunks or wrap it in a Table", name))
  } else if (inherits(value, "Array")) {
    kind <- "array"
    schema <- arrow::schema(arrow::field("data", value$type))
    batches <- list(arrow::RecordBatch$create(data = value, schema = schema))
  } else {
    stop(sprintf("polyglott arrow: cannot export %s of type %s, expected arrow::Array, arrow::RecordBatch or arrow::Table", name, paste(class(value), collapse = "/")))
  }
  .polyglott_arrow$write(schema, batches, path)
  cat(.polyglott_arrow$marker, kind, "\\n", sep = "")
}`;

/** R that installs the adapter helpers; run once per child kernel. */
export function setup(): string {
  return SETUP;
}

/**
 * R that removes Arrow snapshots left by crashed or closed sessions.
 * Files from any session not in `liveSessions` are stale.
 */
export function recoverSnapshots(liveSessions: string[]): string {
  return `(function() {
  live <- c(${liveSessions.map(session => rString(session, 'session id')).join(', ')})
  pattern <- "^\\\\.polyglott-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-.*\\\\.arrow$"
  for (name in list.files(".", all.files = TRUE, full.names = FALSE)) {
    hit <- regexec(pattern, name)
    parts <- regmatches(name, hit)[[1]]
    if (length(parts) == 2L && !(parts[[2]] %in% live)) {
      status <- unlink(name, force = TRUE)
      if (!identical(status, 0L) || file.exists(name)) {
        stop(sprintf("polyglott arrow: could not remove stale snapshot %s", name))
      }
    }
  }
})()`;
}

/** R that removes the given snapshot files or fails if any remain. */
export function removeSnapshots(paths: string[]): string {
  return `local({
  paths <- c(${paths.map(path => JSON.stringify(path)).join(', ')})
  for (path in paths) {
    if (file.exists(path)) {
      status <- unlink(path, force = TRUE)
      if (!identical(status, 0L) || file.exists(path)) {
        stop(sprintf("polyglott arrow: could not remove Arrow snapshot %s", path))
      }
    }
  }
})`;
}

/** R that reads `path` into the kernel global `name` as `kind`. */
export function importValue(
  name: string,
  path: string,
  kind: ArrowKind
): string {
  const variable = rString(name, 'variable name');
  return `assign(${variable}, .polyglott_arrow$read(${rString(
    path,
    'file path'
  )}, ${rKind(kind)}), envir = globalenv())`;
}

/** R that writes the kernel global `name` to `path` and prints the kind marker. */
export function exportValue(name: string, path: string): string {
  return `.polyglott_arrow$export(${rString(name, 'variable name')}, ${rString(
    path,
    'file path'
  )})`;
}
