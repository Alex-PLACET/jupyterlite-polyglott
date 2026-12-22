"""Playwright fixtures for the Polyglott JupyterLite browser tests.

The tests drive a real Chromium against an already built site::

    pip install pytest playwright
    python -m playwright install chromium
    python -m pytest test/browser --site-dir dist
    python -m pytest test/browser --site-dir dist --shard 1/2
    # or against a site you already serve:
    python -m pytest test/browser --site-url http://127.0.0.1:8000

``--site-dir`` serves the directory on an ephemeral localhost port with an
in-process ``ThreadingHTTPServer`` (no background process to race with).
``--site-url`` (or ``POLYGLOTT_SITE_URL``) points at a site served elsewhere.
The site must contain the ``xeus-python``, ``xeus-cpp`` and ``xeus-r`` kernels
with ``pyarrow``/``arrow-cpp``/``r-arrow`` and the ``libarrow_polyglott.so``
mount produced by the ``build_lite`` job of ``.github/workflows/build.yml``.
"""

import functools
import os
import threading
import zlib
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import pytest


def pytest_addoption(parser):
    parser.addoption(
        "--site-dir",
        action="store",
        default=os.environ.get("POLYGLOTT_SITE_DIR"),
        help=(
            "directory of a built JupyterLite site to serve for this test run "
            "(or set POLYGLOTT_SITE_DIR)"
        ),
    )
    parser.addoption(
        "--site-url",
        action="store",
        default=os.environ.get("POLYGLOTT_SITE_URL"),
        help=(
            "URL of an already served JupyterLite site, for example "
            "http://127.0.0.1:8000 (or set POLYGLOTT_SITE_URL)"
        ),
    )
    parser.addoption(
        "--headed",
        action="store_true",
        default=False,
        help="show the browser window instead of running headless",
    )
    parser.addoption(
        "--shard",
        action="store",
        default=os.environ.get("POLYGLOTT_BROWSER_SHARD"),
        metavar="INDEX/COUNT",
        help=(
            "run a stable subset of browser tests, for example 1/2 "
            "(or set POLYGLOTT_BROWSER_SHARD)"
        ),
    )


def pytest_collection_modifyitems(config, items):
    shard = config.getoption("--shard")
    if not shard:
        return
    try:
        index_text, count_text = shard.split("/", 1)
        index, count = int(index_text), int(count_text)
    except ValueError:
        raise pytest.UsageError("--shard must look like INDEX/COUNT, e.g. 1/2")
    if count < 1 or index < 1 or index > count:
        raise pytest.UsageError("--shard requires 1 <= INDEX <= COUNT and COUNT >= 1")
    selected = []
    deselected = []
    for item in items:
        bucket = zlib.crc32(item.nodeid.encode("utf-8")) % count + 1
        (selected if bucket == index else deselected).append(item)
    if deselected:
        config.hook.pytest_deselected(items=deselected)
    items[:] = selected


def _lab_url(origin: str) -> str:
    origin = origin.rstrip("/")
    if origin.endswith(".html"):
        return origin
    if origin.endswith("/lab"):
        return f"{origin}/index.html"
    return f"{origin}/lab/index.html"


@pytest.fixture(scope="session")
def site_origin(request):
    """Serve ``--site-dir`` for this run, or use ``--site-url`` as given."""
    site_dir = request.config.getoption("--site-dir")
    if site_dir:
        directory = os.path.abspath(site_dir)
        if not os.path.isdir(directory):
            pytest.fail(f"--site-dir {site_dir} is not a directory")
        handler = functools.partial(_QuietHandler, directory=directory)
        server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}"
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=10)
        return

    url = request.config.getoption("--site-url")
    if not url:
        pytest.skip(
            "no JupyterLite site to test: pass --site-dir or --site-url "
            "(or set POLYGLOTT_SITE_DIR / POLYGLOTT_SITE_URL)"
        )
    yield url.rstrip("/")


class _QuietHandler(SimpleHTTPRequestHandler):
    def log_message(self, *args):  # keep pytest output readable
        pass


@pytest.fixture(scope="session")
def site_url(site_origin):
    return _lab_url(site_origin)


@pytest.fixture(scope="session")
def browser(request):
    try:
        from playwright.sync_api import sync_playwright
    except ImportError:  # pragma: no cover - dependency hint
        pytest.fail(
            "playwright is not installed: "
            "pip install pytest playwright && python -m playwright install chromium"
        )
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(
            headless=not request.config.getoption("--headed")
        )
        try:
            yield browser
        finally:
            browser.close()


@pytest.fixture
def page(browser, site_url):
    """A fresh browser context on the JupyterLab launcher for one test."""
    context = browser.new_context()
    page = context.new_page()
    page.set_default_timeout(120_000)
    page.set_default_navigation_timeout(180_000)
    page.goto(site_url)
    page.wait_for_selector(".jp-Launcher", timeout=180_000)
    try:
        yield page
    finally:
        context.close()
