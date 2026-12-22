"""Real-browser end-to-end tests for the Polyglott extension.

These tests drive a real Chromium (Playwright) against an already built
JupyterLite site and interact with the notebook UI only: they type code into
cells and press Shift+Enter, then read the prompts and output areas the UI
shows. Nothing is injected into the application and no app state is faked.

Prerequisites
-------------
* A built JupyterLite site containing this extension and the ``xeus-python``,
  ``xeus-cpp`` and ``xeus-r`` kernels with ``pyarrow``/``arrow-cpp``/``r-arrow`` and the
  ``libarrow_polyglott.so`` plus header mounts, i.e. the ``build_lite`` job of
  ``.github/workflows/build.yml``. Without those mounts the Arrow tests fail
  by design: they assert real transfers, not wiring.
* ``pip install pytest playwright && python -m playwright install chromium``

Invocation
----------
::

    python -m pytest test/browser --site-dir dist
    python -m pytest test/browser --site-url http://127.0.0.1:8000

``--site-dir`` serves the built site in-process on an ephemeral localhost port,
so CI needs no background server. ``--site-url`` (or ``POLYGLOTT_SITE_URL``)
points at a site served elsewhere; a bare origin or a ``/lab`` URL is resolved
to the lab app. Add ``--headed`` to watch. Every test opens its own browser
context and notebook, so any test also runs alone with ``-k <name>``; the cases
inside a test are the ordered steps of one user story.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

# C++ cells JIT-compile and both kernels load real Arrow stacks; be generous.
EXECUTION_TIMEOUT_MS = 300_000
NOTEBOOK_READY_TIMEOUT_MS = 180_000
LAUNCHER_TIMEOUT_MS = 180_000

SNAPSHOT_LINE = re.compile(r"^SNAPSHOTS=(\[.*\])$", re.MULTILINE)

#: JupyterLab renders errors and stderr streams alike, so match error names.
ERROR_LINE = re.compile(
    r"^(?:--- )?(?:\w*Error|InvalidMagic|KernelNotFound)\b", re.MULTILINE
)


@dataclass
class Cell:
    """A notebook cell as a user sees it: input prompt and output text."""

    index: int
    prompt: str
    output: str

    @property
    def count(self) -> int:
        match = re.search(r"\[(\d+)\]", self.prompt)
        assert match, f"cell {self.index} shows no execution count: {self.prompt!r}"
        return int(match.group(1))


class Notebook:
    """Drive a Polyglott notebook through the JupyterLab UI."""

    def __init__(self, page):
        self.page = page

    @classmethod
    def open(cls, page) -> "Notebook":
        page.wait_for_selector(".jp-Launcher", timeout=LAUNCHER_TIMEOUT_MS)
        cards = page.locator(".jp-LauncherCard", has_text="Polyglott Kernel")
        assert cards.count() > 0, (
            "the site offers no 'Polyglott Kernel' launcher card; this build "
            "does not include the extension"
        )
        cards.first.click()
        page.wait_for_selector(
            ".jp-Notebook .jp-Notebook-cell", timeout=NOTEBOOK_READY_TIMEOUT_MS
        )
        page.wait_for_function(
            """() => {
                const name = document.querySelector('.jp-KernelName');
                return !!name && name.textContent.includes('Polyglott');
            }""",
            timeout=NOTEBOOK_READY_TIMEOUT_MS,
        )
        return cls(page)

    def _cells(self):
        return self.page.locator(".jp-Notebook .jp-Notebook-cell")

    def _prompt(self, index: int) -> str:
        return self.page.evaluate(
            """(i) => {
                const cell = document.querySelectorAll(
                    '.jp-Notebook .jp-Notebook-cell')[i];
                const prompt = cell && cell.querySelector('.jp-InputPrompt');
                return prompt ? prompt.innerText : null;
            }""",
            index,
        )

    def _ensure_blank_cell(self, index: int) -> None:
        if (self._prompt(index) or "").strip() in ("", "[ ]:"):
            return
        # The last cell already ran: insert a new cell below it and use that.
        self._cells().nth(index).locator(".cm-content").click()
        self.page.keyboard.press("Escape")
        self.page.keyboard.press("B")
        self.page.wait_for_function(
            """(n) => document.querySelectorAll(
                '.jp-Notebook .jp-Notebook-cell').length > n""",
            arg=index + 1,
            timeout=NOTEBOOK_READY_TIMEOUT_MS,
        )

    def run(
        self, code: str, timeout: int = EXECUTION_TIMEOUT_MS, error: bool = False
    ) -> Cell:
        """Type ``code`` into a fresh cell, run it, wait until it finishes.

        The cell must show an error exactly when ``error`` is set.
        """
        index = self._cells().count() - 1
        assert index >= 0, "the notebook has no cell to run"
        self._ensure_blank_cell(index)
        editor = self._cells().nth(index).locator(".cm-content").first
        editor.click()
        editor.fill(code)
        self.page.keyboard.press("Shift+Enter")
        try:
            # The prompt turns into "[n]:" on execute_input, before the outputs
            # finish. Also require the kernel to leave its busy (spinner) state
            # and the cell DOM to settle: fast Arrow errors arrive in the same
            # event-loop turn as execute_reply, so reading immediately can miss
            # the just-rendered output.
            self.page.wait_for_function(
                """(i) => {
                    const cell = document.querySelectorAll(
                        '.jp-Notebook .jp-Notebook-cell')[i];
                    if (!cell) return false;
                    const prompt = cell.querySelector('.jp-InputPrompt');
                    const busy = document.querySelector(
                        '.jp-KernelStatus-icon-container .jp-KernelStatus-spinner');
                    if (!prompt || !/^\\[\\d+\\]:/.test(prompt.innerText) || busy) {
                        return false;
                    }
                    const output = cell.querySelector('.jp-OutputArea');
                    const state = (output ? output.innerHTML : '') + '\\0'
                        + cell.innerText;
                    const previous = window.__polyglottRunState;
                    if (!previous || previous.index !== i || previous.state !== state) {
                        window.__polyglottRunState = {index: i, state, since: performance.now()};
                        return false;
                    }
                    return performance.now() - previous.since >= 200;
                }""",
                arg=index,
                timeout=timeout,
            )
        except Exception as error:
            shown = self._cells().nth(index).inner_text()[:2000]
            raise AssertionError(
                f"cell {index} did not finish within {timeout} ms "
                f"(prompt {self._prompt(index)!r}); it shows:\n{shown}"
            ) from error
        cell = self.cell(index)
        assert bool(ERROR_LINE.search(cell.output)) == error, (
            f"cell {index} {'shows no' if error else 'shows an unexpected'} error:\n"
            f"{cell.output}"
        )
        return cell

    def cell(self, index: int) -> Cell:
        data = self.page.evaluate(
            """(i) => {
                const cell = document.querySelectorAll(
                    '.jp-Notebook .jp-Notebook-cell')[i];
                if (!cell) return null;
                const prompt = cell.querySelector('.jp-InputPrompt');
                const output = cell.querySelector('.jp-OutputArea');
                return {
                    prompt: prompt ? prompt.innerText : '',
                    output: output ? output.innerText : ''
                };
            }""",
            index,
        )
        assert data is not None, f"the notebook has no cell {index}"
        return Cell(index=index, prompt=data["prompt"], output=data["output"])

    def restart_kernel(self) -> None:
        """Restart the kernel through the Kernel menu, confirming the dialog."""
        self.page.locator(".lm-MenuBar-item", has_text="Kernel").first.click()
        self.page.locator(".lm-Menu-itemLabel", has_text="Restart Kernel").first.click()
        dialog = self.page.locator(".jp-Dialog")
        dialog.wait_for(timeout=NOTEBOOK_READY_TIMEOUT_MS)
        dialog.locator("button.jp-mod-accept").click()
        self.page.wait_for_function(
            """() => !document.querySelector('.jp-Dialog')""",
            timeout=NOTEBOOK_READY_TIMEOUT_MS,
        )


def assert_output(cell: Cell, *needles: str) -> None:
    missing = [needle for needle in needles if needle not in cell.output]
    assert not missing, (
        f"cell {cell.index} output is missing {missing}; it shows:\n{cell.output}"
    )


LIST_SNAPSHOTS = """import json as _json, os as _os
print('SNAPSHOTS=' + _json.dumps(sorted(
    name for name in _os.listdir('.')
    if name.startswith('.polyglott') and name.endswith('.arrow'))))"""


def list_snapshots(notebook: Notebook) -> list[str]:
    """Snapshot files the Python kernel sees in its own working directory."""
    cell = notebook.run("%%kernel xeus-python\n" + LIST_SNAPSHOTS)
    match = SNAPSHOT_LINE.search(cell.output)
    assert match, (
        f"cell {cell.index} printed no SNAPSHOTS line; it shows:\n{cell.output}"
    )
    return json.loads(match.group(1))


def snapshots_named(names: list[str], variable: str) -> list[str]:
    return [name for name in names if f"-{variable}-" in name]


def test_arrow_array_record_batch_and_table_round_trip(page):
    """Python exports every Arrow kind; C++ consumes and re-exports them."""
    notebook = Notebook.open(page)

    exported = notebook.run(
        """%%kernel xeus-python
%export arr
%export batch
%export tbl
%export empty
%export empty_tbl
import pyarrow as pa
meta = {b'owner': b'polyglott', b'k': b'v'}
arr = pa.array([1, None, 3], type=pa.int16())
batch = pa.record_batch([arr], names=['n'], metadata=meta)
tbl = pa.Table.from_batches([batch, batch]).replace_schema_metadata(meta)
empty = pa.array([], type=pa.int32())
empty_tbl = pa.table({'s': pa.array([], type=pa.string())}).replace_schema_metadata(meta)
print('PY_EXPORTED')"""
    )
    assert_output(exported, "PY_EXPORTED")

    imported = notebook.run(
        """%%kernel xeus-cpp
%import arr from xeus-python
%import batch from xeus-python
%import tbl from xeus-python
%import empty from xeus-python
%import empty_tbl from xeus-python
%export arr_out
%export batch_out
%export tbl_out
%export empty_out
%export empty_tbl_out
auto arr_out = arr;
auto batch_out = batch;
auto tbl_out = tbl;
auto empty_out = empty;
auto empty_tbl_out = empty_tbl;
std::cout << "ARR " << arr->length() << " " << arr->null_count() << std::endl;
std::cout << "BATCH " << batch->num_rows() << " " << batch->num_columns() << std::endl;
std::cout << "TABLE " << tbl->num_rows() << " " << tbl->num_columns()
          << " " << tbl->column(0)->num_chunks() << std::endl;
std::cout << "EMPTY " << empty->length() << " " << empty_tbl->num_rows() << std::endl;"""
    )
    assert_output(imported, "ARR 3 1", "BATCH 3 1", "TABLE 6 1 2", "EMPTY 0 0")

    returned = notebook.run(
        """%%kernel xeus-python
%import arr_out from xeus-cpp
%import batch_out from xeus-cpp
%import tbl_out from xeus-cpp
%import empty_out from xeus-cpp
%import empty_tbl_out from xeus-cpp
assert isinstance(arr_out, pa.Array), type(arr_out)
assert arr_out.type == pa.int16(), arr_out.type
assert arr_out.to_pylist() == [1, None, 3], arr_out.to_pylist()
assert batch_out.equals(batch, check_metadata=True), 'record batch changed'
assert tbl_out.equals(tbl, check_metadata=True), 'table changed'
assert tbl_out.column(0).num_chunks == 2, tbl_out.column(0).num_chunks
assert empty_out.type == pa.int32() and len(empty_out) == 0, empty_out
assert empty_tbl_out.equals(empty_tbl, check_metadata=True), 'empty table changed'
print('ROUNDTRIP_OK')"""
    )
    assert_output(returned, "ROUNDTRIP_OK")


def test_r_arrow_round_trip_with_python(page):
    """Python exports all Arrow kinds including empty/typed values; R consumes and re-exports them."""
    notebook = Notebook.open(page)

    exported = notebook.run(
        """%%kernel xeus-python
%export r_arr
%export r_batch
%export r_tbl
%export r_empty
%export r_empty_tbl
%export r_dict
import pyarrow as pa
meta = {b'owner': b'polyglott'}
r_arr = pa.array([1, None, 3], type=pa.int16())
r_batch = pa.record_batch([r_arr], names=['n'], metadata=meta)
r_tbl = pa.Table.from_batches([r_batch, r_batch]).replace_schema_metadata(meta)
r_empty = pa.array([], type=pa.int32())
r_empty_tbl = pa.table({'s': pa.array([], type=pa.string())}).replace_schema_metadata(meta)
r_dict = pa.array([], type=pa.dictionary(pa.int32(), pa.string()))
print('R_SOURCE_READY')"""
    )
    assert_output(exported, "R_SOURCE_READY")

    consumed = notebook.run(
        """%%kernel xr
%import r_arr from xeus-python
%import r_batch from xeus-python
%import r_tbl from xeus-python
%import r_empty from xeus-python
%import r_empty_tbl from xeus-python
%import r_dict from xeus-python
%export r_arr_out
%export r_batch_out
%export r_tbl_out
%export r_empty_out
%export r_empty_tbl_out
%export r_dict_out
r_arr_out <- r_arr
r_batch_out <- r_batch
r_tbl_out <- r_tbl
r_empty_out <- r_empty
r_empty_tbl_out <- r_empty_tbl
r_dict_out <- r_dict
cat('R_TYPES', class(r_arr_out)[1], class(r_batch_out)[1], class(r_tbl_out)[1], class(r_empty_out)[1], class(r_dict_out)[1], '\n')
cat('R_DIMS', length(r_arr_out), r_batch_out$num_rows, r_tbl_out$num_rows, r_tbl_out$num_columns, length(r_empty_out), r_empty_tbl_out$num_rows, length(r_dict_out), '\n')
cat('R_DICT_TYPE', r_dict_out$type$ToString(), '\n')"""
    )
    assert_output(
        consumed,
        "R_TYPES Array RecordBatch Table Array DictionaryArray",
        "R_DIMS 3 3 6 1 0 0 0",
        "R_DICT_TYPE dictionary<values=string, indices=int32>",
    )

    back = notebook.run(
        """%%kernel xeus-python
%import r_arr_out from xr
%import r_batch_out from xr
%import r_tbl_out from xr
%import r_empty_out from xr
%import r_empty_tbl_out from xr
%import r_dict_out from xr
assert isinstance(r_arr_out, pa.Array)
assert r_arr_out.type == pa.int16() and r_arr_out.to_pylist() == [1, None, 3]
assert isinstance(r_batch_out, pa.RecordBatch) and r_batch_out.equals(r_batch, check_metadata=True)
assert isinstance(r_tbl_out, pa.Table) and r_tbl_out.equals(r_tbl, check_metadata=True)
assert r_empty_out.type == pa.int32() and len(r_empty_out) == 0
assert r_empty_tbl_out.equals(r_empty_tbl, check_metadata=True)
assert r_dict_out.type == pa.dictionary(pa.int32(), pa.string()) and len(r_dict_out) == 0
print('R_ROUNDTRIP_OK')"""
    )
    assert_output(back, "R_ROUNDTRIP_OK")


def test_r_arrow_bidirectional_alias_failure_and_cleanup(page):
    """R exports to C++, handles failures atomically and keeps snapshots clean."""
    notebook = Notebook.open(page)

    notebook.run(
        """%%kernel xr
%export r_to_cpp
library(arrow)
r_to_cpp <- Array$create(1:3, type = int64())
print('R_EXPORTED')"""
    )

    consumer = notebook.run(
        """%%kernel xeus-cpp
%import r_to_cpp from xr as from_r
std::cout << "R_TO_CPP " << from_r->length() << std::endl;"""
    )
    assert_output(consumer, "R_TO_CPP 3")

    source = notebook.run(
        """%%kernel xeus-python
%export shared
import pyarrow as pa
shared = pa.array([7, 8], type=pa.int32())
print('SHARED')"""
    )
    assert_output(source, "SHARED")

    imported = notebook.run(
        """%%kernel xr
%import shared from xeus-python as xr_shared
%export shared_out
shared_out <- xr_shared
cat('XR_SHARED', length(xr_shared), xr_shared$type$ToString(), '\n')"""
    )
    assert_output(imported, "XR_SHARED 2 int32")

    first = notebook.run(
        """%%kernel xr
%export partial
%export broken
library(arrow)
partial <- Array$create(1:2, type=int32())
broken <- 42
print('SHOULD_NOT_PUBLISH')""",
        error=True,
    )
    assert_output(first, "cannot export broken of type numeric")

    absent = notebook.run(
        """%%kernel xeus-python
%import partial from xr
print('SHOULD_NOT_EXIST')""",
        error=True,
    )
    assert_output(absent, "No Arrow export named partial")
    assert "SHOULD_NOT_EXIST" not in absent.output

    files = list_snapshots(notebook)
    assert snapshots_named(files, "partial") == [], files
    assert snapshots_named(files, "broken") == [], files

    listed = notebook.run(
        """%%kernel xeus-python
%exports from xr"""
    )
    assert_output(listed, "shared_out", "r_to_cpp")

    # A failed deletion must be reported, not silently considered cleaned up.
    old_shared = snapshots_named(list_snapshots(notebook), "shared_out")
    assert len(old_shared) == 1, old_shared
    blocked_path = old_shared[0]
    notebook.run(
        f"""%%kernel xr
unlink({blocked_path!r})
dir.create({blocked_path!r})
cat('BLOCK_CLEANUP', '\n')"""
    )
    blocked = notebook.run(
        """%%kernel xr
%export shared_out
shared_out <- shared_out
cat('R_REEXPORTED', '\n')"""
    )
    assert_output(
        blocked,
        "Could not remove superseded Arrow snapshots",
        "R_REEXPORTED",
    )
    notebook.run(
        f"""%%kernel xr
unlink({blocked_path!r}, recursive = TRUE)
cat('CLEANUP_DIR_REMOVED', '\n')"""
    )


def test_cpp_import_alias_and_reimport(page):
    """`%import ... as` binds the alias; a later reimport reuses the buffer."""
    notebook = Notebook.open(page)

    notebook.run(
        """%%kernel xeus-python
%export value
import pyarrow as pa
value = pa.array([2, 4, 6], type=pa.int64())
print('SOURCE_READY')"""
    )

    aliased = notebook.run(
        """%%kernel xeus-cpp
%import value from xeus-python as renamed
%export renamed_out
auto renamed_out = renamed;
std::cout << "RENAMED " << renamed->length() << " " << renamed->null_count() << std::endl;"""
    )
    assert_output(aliased, "RENAMED 3 0")

    back = notebook.run(
        """%%kernel xeus-python
%import renamed_out from xeus-cpp as back
assert back.to_pylist() == [2, 4, 6], back.to_pylist()
print('ALIAS_OK')"""
    )
    assert_output(back, "ALIAS_OK")

    again = notebook.run(
        """%%kernel xeus-cpp
%import value from xeus-python
std::cout << "AGAIN " << value->length() << " " << value->null_count() << std::endl;"""
    )
    assert_output(again, "AGAIN 3 0")

    # The same C++ name may not switch Arrow kind under the user.
    notebook.run(
        """%%kernel xeus-python
%export value
value = pa.table({'n': pa.array([1, 2], type=pa.int64())})
print('REEXPORTED_AS_TABLE')"""
    )
    conflict = notebook.run(
        """%%kernel xeus-cpp
%import value from xeus-python
std::cout << "SHOULD_NOT_COMPILE" << std::endl;""",
        error=True,
    )
    assert_output(
        conflict, "Cannot reimport value with a different Arrow kind into C++"
    )
    assert "SHOULD_NOT_COMPILE" not in conflict.output, conflict.output


def test_arrow_directive_errors_are_reported(page):
    """Undefined exports, missing exports and malformed directives error."""
    notebook = Notebook.open(page)

    undefined = notebook.run(
        """%%kernel xeus-python
%export never_defined
x = 1""",
        error=True,
    )
    assert_output(
        undefined,
        "NameError",
        "never_defined",
        "not defined in the kernel namespace",
    )

    consumer = notebook.run(
        """%%kernel xeus-cpp
%import never_defined from xeus-python
std::cout << "SHOULD_NOT_RUN" << std::endl;""",
        error=True,
    )
    assert_output(
        consumer, "ArrowTransferError", "No Arrow export named never_defined"
    )
    assert "SHOULD_NOT_RUN" not in consumer.output, consumer.output

    malformed = notebook.run(
        """%%kernel xeus-python
%export
x = 1""",
        error=True,
    )
    assert_output(malformed, "ArrowTransferError", "Invalid Arrow directive")


def test_failed_cells_publish_no_partial_snapshot(page):
    """A failed cell and a failing second export leave no new snapshot."""
    notebook = Notebook.open(page)

    published = notebook.run(
        """%%kernel xeus-python
%export good
import pyarrow as pa
good = pa.array([1, 2, 3], type=pa.int64())
print('GOOD_PUBLISHED')"""
    )
    assert_output(published, "GOOD_PUBLISHED")

    failed = notebook.run(
        """%%kernel xeus-python
%export good
good = pa.array([9], type=pa.int64())
raise RuntimeError('EXPLODE')""",
        error=True,
    )
    assert_output(failed, "RuntimeError: EXPLODE")

    # The failed cell must not have replaced the published snapshot.
    kept = notebook.run(
        """%%kernel xeus-cpp
%import good from xeus-python
std::cout << "KEPT " << good->length() << std::endl;"""
    )
    assert_output(kept, "KEPT 3")

    # The first export of this cell succeeds, the second cannot: neither may
    # become importable.
    half = notebook.run(
        """%%kernel xeus-python
%export first
%export second
first = pa.array([1], type=pa.int64())
second = 42""",
        error=True,
    )
    assert_output(half, "cannot export second of type int")

    missing = notebook.run(
        """%%kernel xeus-cpp
%import first from xeus-python
std::cout << "SHOULD_NOT_RUN" << std::endl;""",
        error=True,
    )
    assert_output(missing, "No Arrow export named first")
    assert "SHOULD_NOT_RUN" not in missing.output, missing.output


def test_superseded_and_failed_snapshots_are_removed(page):
    """Re-exporting replaces the old file; failed exports leave none."""
    notebook = Notebook.open(page)

    notebook.run(
        """%%kernel xeus-python
%export data
import pyarrow as pa
data = pa.array([1], type=pa.int64())"""
    )
    first = snapshots_named(list_snapshots(notebook), "data")
    assert len(first) == 1, first

    notebook.run(
        """%%kernel xeus-python
%export data
data = pa.array([2, 2], type=pa.int64())"""
    )
    second = snapshots_named(list_snapshots(notebook), "data")
    assert len(second) == 1, (
        f"the superseded snapshot was not removed, still present: {second}"
    )
    assert second[0] not in first, (first, second)

    broken = notebook.run(
        """%%kernel xeus-python
%export broken
broken = 5""",
        error=True,
    )
    assert_output(broken, "cannot export broken of type int")

    after_failure = list_snapshots(notebook)
    assert snapshots_named(after_failure, "broken") == [], (
        f"a failed export left a snapshot behind: {after_failure}"
    )

    consumer = notebook.run(
        """%%kernel xeus-cpp
%import data from xeus-python
std::cout << "DATA " << data->length() << std::endl;"""
    )
    assert_output(consumer, "DATA 2")


def test_prompts_show_consecutive_execution_counts(page):
    """Every executed cell consumes exactly one user-visible count."""
    notebook = Notebook.open(page)

    counts = [
        notebook.run("%%kernel xeus-python\nprint('one')").count,
        notebook.run(
            "%%kernel xeus-cpp\n#include <iostream>\nstd::cout << \"two\" << std::endl;"
        ).count,
        notebook.run("%%kernel xeus-python\n%export nope\nx = 1", error=True).count,
        notebook.run("%%kernel xeus-python\nprint('four')").count,
        notebook.run("%%kernel xeus-cpp\nstd::cout << \"five\" << std::endl;").count,
    ]
    assert counts == [1, 2, 3, 4, 5], (
        f"execution counts are not consecutive in the prompts: {counts}"
    )


def test_directive_cells_reject_extra_words_and_allow_empty_body(page):
    """Malformed directives error; a directive-only cell runs cleanly."""
    notebook = Notebook.open(page)

    notebook.run(
        """%%kernel xeus-python
import pyarrow as pa
exported_value = pa.array([1], type=pa.int64())"""
    )
    notebook.run(
        """%%kernel xeus-python
%export exported_value
exported_value = pa.array([1, 2], type=pa.int64())"""
    )
    malformed = notebook.run(
        """%%kernel xeus-python
%export exported_value extra""",
        error=True,
    )
    assert_output(malformed, "ArrowTransferError", "Invalid Arrow directive")

    no_code = notebook.run(
        """%%kernel xeus-python
%import exported_value from xeus-python"""
    )
    assert "ArrowTransferError" not in no_code.output, no_code.output
    assert "NameError" not in no_code.output, no_code.output


def test_exports_listing_and_missing_name_hints(page):
    """%exports shows the snapshot names and imports list alternatives on error."""
    notebook = Notebook.open(page)

    notebook.run(
        """%%kernel xeus-python
%export beta
%export alpha
import pyarrow as pa
beta = pa.array([2], type=pa.int64())
alpha = pa.array([1], type=pa.int64())"""
    )
    listed = notebook.run("%%kernel xeus-python\n%exports from xeus-python")
    assert_output(listed, "Available exports from xeus-python: alpha, beta")

    missing = notebook.run(
        """%%kernel xeus-cpp
%import absent from xeus-python
std::cout << "SHOULD_NOT_RUN" << std::endl;""",
        error=True,
    )
    assert_output(
        missing,
        "No Arrow export named absent from xeus-python",
        "Available exports from xeus-python: alpha, beta",
    )
    assert "SHOULD_NOT_RUN" not in missing.output, missing.output

    mixed = notebook.run(
        """%%kernel xeus-python
%exports from xeus-python
x = 1""",
        error=True,
    )
    assert_output(mixed, "Put %exports from on a cell by itself")
    assert "NameError" not in mixed.output, mixed.output


def test_orphaned_snapshot_is_recovered_on_new_session(page):
    """A new session removes dead snapshots; C++ recovery runs before export."""
    notebook = Notebook.open(page)

    stale = ".polyglott-22222222-2222-2222-2222-222222222222-xpython-gone-1.arrow"
    notebook.run(
        f"""%%kernel xeus-python
open({stale!r}, 'wb').write(b'stale')
print('STALE_CREATED')"""
    )
    assert stale in list_snapshots(notebook)

    # Restarting creates a new Polyglott kernel with a new Web Lock session.
    # The first Arrow transfer after restart is in C++, exercising the C++
    # recovery path; the orphaned Python file must be gone afterwards.
    notebook.restart_kernel()
    exported = notebook.run(
        """%%kernel xeus-cpp
%export fresh_cpp
arrow::Int64Builder builder;
builder.Append(7);
auto built = builder.Finish();
auto batch = arrow::RecordBatch::Make(
    arrow::schema({arrow::field("n", arrow::int64())}), 1, {*built});
auto fresh_cpp = arrow::Table::FromRecordBatches({batch}).ValueOrDie();
std::cout << "CPP_EXPORTED " << fresh_cpp->num_rows() << std::endl;"""
    )
    assert_output(exported, "CPP_EXPORTED 1")
    remaining = list_snapshots(notebook)
    assert stale not in remaining, (
        f"the dead session's snapshot was not recovered by the C++ kernel: {remaining}"
    )
    assert len(snapshots_named(remaining, "fresh_cpp")) == 1, remaining


def test_restart_removes_previous_session_snapshots(page):
    """Kernel restart removes the snapshots of the session it replaces."""
    notebook = Notebook.open(page)

    notebook.run(
        """%%kernel xeus-python
%export keep
import pyarrow as pa
keep = pa.array([1, 2, 3], type=pa.int64())"""
    )
    before = snapshots_named(list_snapshots(notebook), "keep")
    assert len(before) == 1, f"the export produced no snapshot: {before}"

    notebook.restart_kernel()

    # Cleanup runs asynchronously after the restart; poll from the fresh
    # kernel with a bound so a missing cleanup fails instead of hanging.
    cell = notebook.run(
        """%%kernel xeus-python
import json as _json, os as _os, time as _time
deadline = _time.time() + 20
left = None
while _time.time() < deadline:
    left = sorted(name for name in _os.listdir('.')
                  if name.startswith('.polyglott') and name.endswith('.arrow'))
    if not left:
        break
    _time.sleep(0.5)
print('SNAPSHOTS=' + _json.dumps(left))"""
    )
    match = SNAPSHOT_LINE.search(cell.output)
    assert match, f"cell {cell.index} printed no SNAPSHOTS line:\n{cell.output}"
    assert json.loads(match.group(1)) == [], (
        f"restart left the previous session's snapshots behind: {match.group(1)}"
    )
