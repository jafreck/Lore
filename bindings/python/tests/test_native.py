"""Exercise the installed wheel, not the source tree or a development install."""

import os
import shutil
import unittest
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import lore

PACKAGE = Path(__file__).resolve().parents[1]
ROOT = PACKAGE.parents[1] / "tests/fixtures/golden/ts-demo"


class NativeTests(unittest.TestCase):
    def setUp(self):
        self.work = PACKAGE / f".test-{os.getpid()}-{self._testMethodName}"
        self.work.mkdir()
        self.addCleanup(shutil.rmtree, self.work)
        self.db = self.work / "lore.db"

    def build(self, root=ROOT, *, scip_files=(ROOT / "index.scip",), **kwargs):
        return lore.index_codebase(
            root, db_path=self.db, scip_files=scip_files, run_indexers=False, **kwargs
        )

    def test_golden(self):
        self.assertTrue(Path(lore.__file__).with_name("py.typed").exists())
        events = []
        result = self.build(
            strict=True,
            on_progress=events.append,
            indexers=[lore.ScipIndexerSpec("scip-typescript", ["typescript"], "not-installed", [])],
        )
        self.assertEqual(
            [e.stage for e in events],
            ["discovered", "loading", "ingesting", "finalizing", "indexed"],
        )
        self.assertEqual(events[-1].symbols, 8)
        self.assertEqual(result.units[0].indexer, "precomputed")
        with lore.Index.open(result.db_path) as index, index.snapshot() as view:
            self.assertEqual(view.status().scip_indexed_files, 2)
            self.assertEqual(view.overview().languages[0].symbols, 8)
            files = view.list_files(path_prefix=Path("src"))
            self.assertEqual([f.path for f in files], ["src/auth.ts", "src/main.ts"])
            self.assertEqual(view.file(ROOT / "src/auth.ts"), files[0])
            self.assertIsNone(view.file("missing"))
            imports = view.list_file_imports()
            self.assertEqual(imports[0].target_file, "src/auth.ts")
            self.assertEqual(view.inspect_file("src/main.ts").imports, imports)
            self.assertEqual(view.file_graph().edges[0].kinds, {"call": 1, "type_ref": 3})

            symbol = view.resolve_symbol({"name": "JwtAuth::verify", "kind": "method"})
            self.assertEqual(symbol.id, "142d3d703aa14b2cfd97")
            hit = index.search("JwtAuth::verify", kind="method").symbols[0]
            self.assertIsInstance(hit, lore.SymbolRecord)
            self.assertEqual(hit.id, symbol.id)
            self.assertEqual(view.symbol(symbol.id), symbol)
            self.assertIsNone(view.symbol("missing"))
            self.assertEqual(
                view.symbols_by_id([symbol.id, "missing", symbol.id]), [symbol, None, symbol]
            )
            inspection = view.inspect_symbol({"id": hit.id}, include_source=True)
            self.assertEqual(inspection.parent.name, "JwtAuth")
            self.assertEqual(inspection.source, view.source(symbol_id=hit.id))
            line = view.source(path=symbol.file_path, start_line=9, end_line=9)
            self.assertIn("validateFormat", line.content)
            self.assertIsNone(line.symbol)
            self.assertEqual(view.callers(hit).edges[0].source_name, "handleRequest")
            self.assertEqual(view.callees(symbol).edges[0].target_name, "validateFormat")
            self.assertEqual(
                view.relations(file="src/main.ts", direction="outgoing").anchor.type, "file"
            )
            self.assertEqual(view.relations(hit, depth=None, limit=None).anchor.symbol.id, hit.id)
            trace = view.trace("run", to="validateFormat", max_depth=None)
            self.assertEqual(
                [step.symbol.qualified_name for step in trace.steps],
                ["run", "handleRequest", "JwtAuth.verify", "validateFormat"],
            )
            self.assertEqual(view.shortest_path("run", "validateFormat"), trace)
            self.assertEqual(view.call_tree("run").mode, "call_tree")
            graph = view.community_graph(max_nodes=None, max_edges=None)
            self.assertEqual(graph.edges[0].from_, graph.nodes[1].id)
            self.assertEqual(view.resolve_community(graph.nodes[0].id).whole_files, ["src/auth.ts"])

    def test_sequence_arguments(self):
        self.build(scip_files=deque([ROOT / "index.scip"]), languages=deque(["typescript"]))
        with lore.Index.open(self.db) as index:
            run = index.resolve_symbol("run")
            ids = deque([run.id, "missing", run.id])
            self.assertEqual(index.symbols_by_id(ids), [run, None, run])
            edges = []
            index.scan_edges(edges.extend, kinds=deque(["call"]), source=run.id)
            self.assertEqual([e.target_name for e in edges], ["handleRequest"])
            for invalid in (run.id, b"", bytearray(), {run.id}):
                with self.subTest(invalid=invalid), self.assertRaises(lore.LoreError) as failure:
                    index.symbols_by_id(invalid)
                self.assertEqual(failure.exception.code, "INVALID_ARGUMENT")

    def test_scan_batches_and_early_exit(self):
        self.build()
        with lore.Index.open(self.db) as index, index.snapshot() as view:
            batches = []
            view.scan_symbols(batches.append, batch_size=3)
            self.assertEqual([len(batch) for batch in batches], [3, 3, 2])
            symbols = [s for batch in batches for s in batch]
            self.assertEqual(
                symbols,
                sorted(
                    symbols, key=lambda s: (s.file_path, s.selection_line, s.selection_col, s.id)
                ),
            )
            edges = []
            index.scan_edges(edges.extend, kinds=["call"], source=view.resolve_symbol("run").id)
            self.assertEqual([e.target_name for e in edges], ["handleRequest"])

            def stop(batch):
                with self.assertRaisesRegex(lore.LoreError, "running a scan"):
                    view.status()
                batches.append(batch)
                return False

            batches.clear()
            view.scan_edges(stop, batch_size=1)
            self.assertEqual(len(batches), 1)

            def fail(batch):
                raise RuntimeError("visitor")

            with self.assertRaisesRegex(RuntimeError, "visitor"):
                view.scan_symbols(fail)
            self.assertEqual(view.status().symbols, 8)

    @unittest.skipUnless(Path("/proc/self/fd").is_dir(), "requires procfs")
    def test_retained_tracebacks_release_snapshots(self):
        self.build()

        def db_open():
            return any(fd.resolve() == self.db for fd in Path("/proc/self/fd").iterdir())

        def fail(batch):
            raise RuntimeError("visitor")

        # assertRaises clears traceback frames, masking references to native methods.
        errors = []
        with lore.Index.open(self.db) as index:
            try:
                index.inspect_symbol("missing")
            except lore.LoreError as exc:
                errors.append(exc)
            self.assertFalse(db_open())
            with index.snapshot() as view:
                self.assertTrue(db_open())
                try:
                    view.scan_symbols(fail)
                except RuntimeError as exc:
                    errors.append(exc)
            self.assertFalse(db_open())
        self.assertEqual(len(errors), 2)

    def test_close_threads_and_replacement(self):
        self.build()
        with lore.Index.open(self.db) as index:
            view = index.snapshot()
            if os.name == "posix":
                self.build(scip_files=[])
                self.assertEqual(index.status().symbols, 0)
        with self.assertRaisesRegex(lore.LoreError, "Closed"):
            index.snapshot()
        with view, ThreadPoolExecutor(max_workers=4) as pool:
            hits = pool.map(lambda _: view.search("run").symbols[0].name, range(12))
            self.assertEqual(list(hits), ["run"] * 12)
        view.close()
        view.dispose()
        with self.assertRaisesRegex(lore.LoreError, "Closed"):
            view.status()

    def test_omitted_and_none_limits(self):
        root = self.work / "copy"
        shutil.copytree(ROOT, root)
        for i in range(20):
            (root / f"extra{i}.ts").write_text("export {};")
        self.build(root)
        with lore.Index.open(self.db) as index:
            self.assertEqual(len(index.search("", target="files").files), 20)
            self.assertEqual(len(index.search("", target="files", limit=None).files), 22)
            self.assertEqual(len(index.search("", target="files", limit=1).files), 1)

    def test_structured_errors(self):
        with self.assertRaises(lore.SchemaError) as missing:
            lore.Index.open(self.db)
        self.assertEqual(missing.exception.code, "SCHEMA_INCOMPATIBLE")
        self.build()
        with self.assertRaises(lore.IndexingError) as strict:
            self.build(scip_files=[], strict=True)
        self.assertEqual(strict.exception.code, "INDEXING_FAILED")
        self.assertEqual(strict.exception.failed_units[0].status, "skipped")
        with lore.Index.open(self.db) as index:
            with self.assertRaises(lore.AmbiguousSymbolError) as ambiguous:
                index.resolve_symbol("verify")
            self.assertEqual(ambiguous.exception.code, "AMBIGUOUS_SYMBOL")
            self.assertEqual([c.line for c in ambiguous.exception.candidates], [2, 8])
            for code, action in [
                ("FILE_NOT_FOUND", lambda: index.inspect_file("missing")),
                ("SYMBOL_NOT_FOUND", lambda: index.inspect_symbol("missing")),
                ("COMMUNITY_NOT_FOUND", lambda: index.resolve_community("missing")),
                ("INVALID_ARGUMENT", lambda: index.resolve_symbol({"id": "a", "name": "b"})),
                ("INVALID_ARGUMENT", lambda: index.source()),
                ("INVALID_ARGUMENT", lambda: index.relations("run", file="src/main.ts")),
                ("INVALID_ARGUMENT", lambda: index.search("", limit=-1)),
                ("INVALID_ARGUMENT", lambda: index.trace("run", max_depth=0)),
                ("INVALID_ARGUMENT", lambda: index.scan_edges(print, batch_size=0)),
            ]:
                with self.subTest(code=code), self.assertRaises(lore.LoreError) as failure:
                    action()
                self.assertEqual(failure.exception.code, code)

    def test_cancellation_and_observer_errors(self):
        token = lore.CancellationToken()
        with self.assertRaises(lore.CancelledError) as cancelled:
            self.build(cancel=token, on_progress=lambda _: token.cancel())
        self.assertEqual(cancelled.exception.code, "CANCELLED")
        self.assertTrue(token.is_cancelled())
        with self.assertRaises(lore.CancelledError):
            self.build(cancel=token)
        error = RuntimeError("observer")

        def fail(event):
            if event.stage == "finalizing":
                raise error

        with self.assertRaises(RuntimeError) as caught:
            self.build(on_progress=fail)
        self.assertIs(caught.exception, error)
        self.assertFalse(self.db.exists())
