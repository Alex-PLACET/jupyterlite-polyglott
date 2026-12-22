type ArrowKind = 'array' | 'record_batch' | 'table';

export function setup(): string {
  return `#include <CppInterOp/CppInterOp.h>
#include <dlfcn.h>
#include <stdexcept>
Cpp::AddIncludePath("/include");
if (!dlopen("/lib/libarrow_polyglott.so", RTLD_NOW | RTLD_GLOBAL)) {
  throw std::runtime_error(std::string("Cannot load Arrow C++ library: ") + dlerror());
}`;
}

export function initialize(): string {
  return `#include <arrow/api.h>
#include <arrow/io/api.h>
#include <arrow/ipc/api.h>
#include <cstdio>
#include <iostream>
#include <memory>
#include <string>
#include <type_traits>
#include <vector>

namespace polyglott_arrow {
template <typename T>
T value(arrow::Result<T> result) {
  if (!result.ok()) throw std::runtime_error(result.status().ToString());
  return std::move(result).ValueOrDie();
}

void check(const arrow::Status& status) {
  if (!status.ok()) throw std::runtime_error(status.ToString());
}

std::shared_ptr<arrow::ipc::RecordBatchFileReader> reader(const std::string& path) {
  auto file = value(arrow::io::ReadableFile::Open(path));
  return value(arrow::ipc::RecordBatchFileReader::Open(file));
}

std::shared_ptr<arrow::RecordBatch> read_batch(const std::string& path) {
  auto file = reader(path);
  if (file->num_record_batches() != 1)
    throw std::runtime_error("Expected exactly one Arrow record batch");
  return value(file->ReadRecordBatch(0));
}

std::shared_ptr<arrow::Array> read_array(const std::string& path) {
  auto batch = read_batch(path);
  if (batch->num_columns() != 1)
    throw std::runtime_error("Expected exactly one Arrow array column");
  return batch->column(0);
}

std::shared_ptr<arrow::Table> read_table(const std::string& path) {
  auto file = reader(path);
  std::vector<std::shared_ptr<arrow::RecordBatch>> batches;
  for (int i = 0; i < file->num_record_batches(); ++i)
    batches.push_back(value(file->ReadRecordBatch(i)));
  return value(arrow::Table::FromRecordBatches(file->schema(), batches));
}

template <typename T>
void write(const std::shared_ptr<T>& object, const std::string& path) {
  if (!object) throw std::runtime_error("Cannot export a null Arrow object");
  try {
    std::shared_ptr<arrow::Schema> schema;
    if constexpr (std::is_base_of_v<arrow::Array, T>) {
      schema = arrow::schema({arrow::field("data", object->type())});
    } else if constexpr (std::is_base_of_v<arrow::RecordBatch, T> ||
                         std::is_base_of_v<arrow::Table, T>) {
      schema = object->schema();
    } else {
      throw std::runtime_error("Expected an Arrow array, record batch, or table");
    }
    auto output = value(arrow::io::FileOutputStream::Open(path));
    auto options = arrow::ipc::IpcWriteOptions::Defaults();
    options.use_threads = false;
    options.unify_dictionaries = true;
    auto writer = value(arrow::ipc::MakeFileWriter(output.get(), schema, options));
    if constexpr (std::is_base_of_v<arrow::Array, T>) {
      auto batch = arrow::RecordBatch::Make(schema, object->length(), {object});
      check(writer->WriteRecordBatch(*batch));
    } else if constexpr (std::is_base_of_v<arrow::RecordBatch, T>) {
      check(writer->WriteRecordBatch(*object));
    } else if constexpr (std::is_base_of_v<arrow::Table, T>) {
      check(writer->WriteTable(*object));
    }
    check(writer->Close());
    check(output->Close());
  } catch (...) {
    std::remove(path.c_str());
    throw;
  }
  if constexpr (std::is_base_of_v<arrow::Array, T>)
    std::cout << "__POLYGLOTT_ARROW_KIND__:array" << std::endl;
  else if constexpr (std::is_base_of_v<arrow::RecordBatch, T>)
    std::cout << "__POLYGLOTT_ARROW_KIND__:record_batch" << std::endl;
  else if constexpr (std::is_base_of_v<arrow::Table, T>)
    std::cout << "__POLYGLOTT_ARROW_KIND__:table" << std::endl;
}

template <typename T>
void write(const T&, const std::string&) {
  throw std::runtime_error("Expected an Arrow array, record batch, or table");
}
}`;
}

/**
 * C++ that removes Arrow snapshots left by crashed or closed sessions.
 * `liveSessions` are the session ids currently held with Web Locks; files from
 * any other session are stale and safe to delete.
 */
export function recoverSnapshots(liveSessions: string[]): string {
  return `#include <cstdio>
#include <dirent.h>
#include <set>
#include <stdexcept>
#include <string>
{
  const std::string prefix = ".polyglott-";
  const std::string suffix = ".arrow";
  const std::set<std::string> live = {${liveSessions
    .map(session => JSON.stringify(session))
    .join(', ')}};
  DIR* directory = opendir(".");
  if (!directory)
    throw std::runtime_error("Cannot scan the working directory for stale Arrow snapshots");
  while (dirent* entry = readdir(directory)) {
    const std::string name(entry->d_name);
    if (name.size() < prefix.size() + 36 + 1 + suffix.size() ||
        name.compare(0, prefix.size(), prefix) != 0 ||
        name.compare(name.size() - suffix.size(), suffix.size(), suffix) != 0 ||
        name[prefix.size() + 36] != '-')
      continue;
    const std::string session = name.substr(prefix.size(), 36);
    bool valid = true;
    for (size_t i = 0; i < session.size(); ++i) {
      const char c = session[i];
      const bool hyphen = i == 8 || i == 13 || i == 18 || i == 23;
      if (hyphen ? c != '-' : !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) {
        valid = false;
        break;
      }
    }
    if (valid && !live.count(session))
      std::remove(name.c_str());
  }
  closedir(directory);
}`;
}

export function importValue(
  name: string,
  path: string,
  kind: ArrowKind,
  declare = true
): string {
  const reader = {
    array: 'read_array',
    record_batch: 'read_batch',
    table: 'read_table'
  }[kind];
  return `${declare ? 'auto ' : ''}${name} = polyglott_arrow::${reader}(${JSON.stringify(path)});`;
}

export function exportValue(name: string, path: string): string {
  return `polyglott_arrow::write(${name}, ${JSON.stringify(path)});`;
}
