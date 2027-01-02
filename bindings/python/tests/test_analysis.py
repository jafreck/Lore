"""Strictly typed consumer of the installed wheel and the shared golden partition."""

import os
import shutil
import unittest
from pathlib import Path

import lore

PACKAGE = Path(__file__).resolve().parents[1]
ROOT = PACKAGE.parents[1] / "tests/fixtures/golden/ts-demo"
MAIN, AUTH = "src/main.ts", "src/auth.ts"
JWT, VERIFY = "2c3f63b0ba7b47412b93", "142d3d703aa14b2cfd97"
FORMAT, HANDLE, RUN = "d0f70327c7ecfd946704", "45629b2d3b5c911969a6", "da3fbbbe778db3283d13"
GROUPS = (
    lore.Group("app", lore.Scope(files=(MAIN,))),
    lore.Group("auth", lore.Scope(ranges=(lore.SourceRange(AUTH, 1, 11),))),
    lore.Group("format", lore.Scope(ranges=(lore.SourceRange(AUTH, 13, 15),))),
)
CALLS = lore.DependencyRequest(
    lore.Projection("partition", groups=GROUPS),
    kinds=("call",),
    impact="format",
    dependencies_of="app",
)


class AnalysisTests(unittest.TestCase):
    def setUp(self) -> None:
        self.work = PACKAGE / f".test-{os.getpid()}-{self._testMethodName}"
        self.work.mkdir()
        self.addCleanup(shutil.rmtree, self.work)
        self.db = self.work / "lore.db"

    def golden(self) -> lore.Snapshot:
        lore.index_codebase(
            ROOT, db_path=self.db, scip_files=[ROOT / "index.scip"], run_indexers=False
        )
        with lore.Index.open(self.db) as index:
            return index.snapshot()

    def test_projection_rejects_unrelated_fields(self) -> None:
        with self.golden() as view:
            for projection in (lore.Projection("file", depth=1), lore.Projection("unit", groups=GROUPS)):
                with self.assertRaises(lore.LoreError) as failure:
                    view.dependency_graph(lore.DependencyRequest(projection))
                self.assertEqual(failure.exception.code, "INVALID_ARGUMENT")

    def test_calls_and_reassignment(self) -> None:
        with self.golden() as view:
            graph = view.dependency_graph(CALLS)
            app, auth, fmt = (lore.VertexId("group", g.id) for g in GROUPS)
            self.assertEqual(graph.total, lore.CountsByKind(3, {"call": 3}))
            self.assertEqual(
                [(e.from_, e.to, e.weight, e.by_kind) for e in graph.edges],
                [(app, auth, 1, {"call": 1}), (auth, fmt, 1, {"call": 1})],
            )
            self.assertEqual(
                [(n.id, n.internal.weight) for n in graph.nodes], [(app, 1), (auth, 0), (fmt, 0)]
            )
            self.assertEqual(graph.cycles, ())
            self.assertEqual(graph.impact, (app, auth))
            self.assertEqual(graph.dependencies, (auth, fmt))
            dag = graph.condensation
            self.assertEqual(dag.edges, ((0, 1), (1, 2)))
            self.assertEqual(
                [dag.components[i] for i in dag.dependency_order], [(fmt,), (auth,), (app,)]
            )
            for a, b, path, line, col, source, target in (
                (app, auth, MAIN, 4, 15, HANDLE, VERIFY),
                (auth, fmt, AUTH, 9, 12, VERIFY, FORMAT),
                (app, app, MAIN, 9, 10, RUN, HANDLE),
            ):
                proof = view.dependency_evidence(CALLS, from_=a.id, to=b, limit=1)
                self.assertFalse(proof.truncated)
                (site,) = proof.items
                self.assertEqual((site.from_, site.to, site.kind), (a, b, "call"))
                self.assertEqual((site.source_file, site.line, site.col), (path, line, col))
                self.assertEqual((site.source_id, site.target_id), (source, target))
                assert site.target is not None
                self.assertEqual(site.target.id, target)
                if target == FORMAT:
                    self.assertEqual(
                        (site.target.path, site.target.start_line, site.target.end_line),
                        (AUTH, 13, 15),
                    )

            community = "c-52bde164ffc0e1bc"
            merged = lore.Group("auth", lore.Scope(communities=(community,)))
            self.assertEqual(
                view.resolve_communities([community])[community], view.resolve_scope(merged.scope)
            )
            moved = lore.DependencyRequest(
                lore.Projection("partition", groups=(GROUPS[0], merged)), kinds=("call",)
            )
            after = view.dependency_graph(moved)
            self.assertNotEqual(graph.analysis_fingerprint, after.analysis_fingerprint)
            self.assertEqual(after.edges, graph.edges[:1])
            self.assertEqual(after.nodes[1].internal.weight, 1)
            coupled = lore.Group("app", lore.Scope(files=(MAIN,), ranges=GROUPS[2].scope.ranges))
            cyclic = lore.DependencyRequest(
                lore.Projection("partition", groups=(coupled, GROUPS[1])), kinds=("call",)
            )
            self.assertEqual(view.dependency_graph(cyclic).cycles, ((app, auth),))
            self.assertEqual(view.dependency_graph(CALLS), graph)

    def test_partition_preserves_opaque_names_in_native_order(self) -> None:
        groups = (
            lore.Group("2", GROUPS[0].scope),
            lore.Group("__proto__", GROUPS[1].scope),
            lore.Group("10", GROUPS[2].scope),
        )
        with self.golden() as view:
            report = view.resolve_partition(groups)
            self.assertEqual(tuple(report.groups), ("10", "2", "__proto__"))
            self.assertEqual(report.groups["10"].symbols, (FORMAT,))
            self.assertEqual(report.groups["2"].files, (MAIN,))
            self.assertIn(VERIFY, report.groups["__proto__"].symbols)

    def test_ownership_conflicts_and_boundaries(self) -> None:
        with self.golden() as view:
            partial = GROUPS[:2]
            report = view.resolve_partition(partial)
            self.assertIn(VERIFY, report.groups["auth"].symbols)
            self.assertEqual(report.coverage.unassigned_symbols, (FORMAT,))
            self.assertEqual(view.owner_of(partial, symbol_id=VERIFY), "auth")
            self.assertIsNone(view.owner_at(partial, path=AUTH, line=13))
            (decl,) = view.declarations(lore.Scope(symbols=(JWT,)), top_level=True)
            self.assertEqual(decl.id, JWT)
            request = lore.DependencyRequest(
                lore.Projection("partition", groups=partial), kinds=("call",)
            )
            graph = view.dependency_graph(request)
            self.assertEqual(graph.nodes[1].outgoing_boundary.weight, 1)
            self.assertEqual(graph.external.weight, 0)
            unassigned = lore.Boundary("unassigned")
            self.assertEqual(graph.boundaries[0].to, unassigned)
            proof = view.dependency_evidence(request, from_="auth", to=unassigned)
            self.assertEqual(proof.items[0].target_id, FORMAT)

            conflict = GROUPS + (lore.Group("other", lore.Scope(symbols=(JWT,))),)
            diagnostics = view.validate_partition(conflict)
            problem = next(d for d in diagnostics if d.symbol_id == JWT)
            self.assertEqual(
                (problem.code, problem.groups, problem.selector),
                ("duplicateDeclaration", ("auth", "other"), AUTH),
            )
            with self.assertRaises(lore.InvalidPartitionError) as error:
                invalid = lore.Projection("partition", groups=conflict)
                view.dependency_graph(lore.DependencyRequest(invalid))
            self.assertEqual(error.exception.code, "INVALID_PARTITION")
            self.assertEqual(error.exception.diagnostics, diagnostics)
            cut = lore.SourceRange(AUTH, 7, 9)
            issues = view.validate_partition([lore.Group("cut", lore.Scope(ranges=(cut,)))])
            problem = next(d for d in issues if d.code == "cutDeclaration")
            self.assertEqual(
                (problem.symbol_id, problem.actual, problem.expected),
                (JWT, cut, lore.SourceRange(AUTH, 7, 11)),
            )

    @unittest.skipUnless(os.name == "posix", "requires replacement of an open database")
    def test_pinned_evidence_after_replacement(self) -> None:
        request = lore.DependencyRequest(
            lore.Projection("file"), scope=lore.Scope(files=(MAIN,)), kinds=("call",)
        )
        main = lore.VertexId("file", MAIN)
        with self.golden() as old:
            fingerprint = old.snapshot_fingerprint()
            self.assertEqual(
                old.dependency_graph(request).boundaries[0].to, lore.Boundary("outsideScope")
            )
            lore.index_codebase(
                ROOT,
                db_path=self.db,
                scip_files=[ROOT / "index.scip"],
                include=[MAIN],
                run_indexers=False,
            )
            with lore.Index.open(self.db) as index, index.snapshot() as new:
                self.assertNotEqual(new.snapshot_fingerprint(), fingerprint)
                self.assertEqual(new.dependency_graph(request).external.weight, 1)
                proof = new.dependency_evidence(request, from_=main, to=lore.Boundary("external"))
                self.assertIsNone(proof.items[0].target)
                self.assertEqual(proof.items[0].target_id, VERIFY)
            kept = old.dependency_evidence(request, from_=main, to=lore.Boundary("outsideScope"))
            self.assertIsNotNone(kept.items[0].target)
            self.assertEqual(kept.items[0].target_id, VERIFY)

    def test_evidence_batches_and_cancellation(self) -> None:
        request = lore.DependencyRequest(lore.Projection("file"))
        a, b = lore.VertexId("file", MAIN), lore.VertexId("file", AUTH)
        with self.golden() as view:
            bounded = view.dependency_evidence(request, from_=a, to=b, limit=1)
            self.assertTrue(bounded.truncated)
            batches: list[list[lore.DependencyEvidence]] = []
            view.scan_dependency_evidence(request, batches.append, from_=a, to=b, batch_size=3)
            self.assertEqual([len(batch) for batch in batches], [3, 1])
            self.assertEqual((batches[0][0],), bounded.items)

            def stop(batch: list[lore.DependencyEvidence]) -> bool:
                with self.assertRaisesRegex(lore.LoreError, "running a scan"):
                    view.dependency_graph(request)
                batches.append(batch)
                return False

            batches.clear()
            view.scan_dependency_evidence(request, stop, from_=a, to=b, batch_size=1)
            self.assertEqual(batches, [list(bounded.items)])
            failure = RuntimeError("visitor")

            def fail(batch: list[lore.DependencyEvidence]) -> None:
                raise failure

            with self.assertRaises(RuntimeError) as caught:
                view.scan_dependency_evidence(request, fail, from_=a, to=b)
            self.assertIs(caught.exception, failure)
            token = lore.CancellationToken()
            with self.assertRaises(lore.CancelledError):
                view.scan_dependency_evidence(
                    request, lambda _: token.cancel(), from_=a, to=b, batch_size=1, cancel=token
                )
            with self.assertRaises(lore.CancelledError):
                view.dependency_graph(request, cancel=token)
            self.assertEqual(view.dependency_graph(request).edges[0].weight, 4)

    def test_cancel_scans_after_first_batch(self) -> None:
        with self.golden() as view:
            for scan in (view.scan_symbols, view.scan_edges):
                with self.subTest(scan=scan.__name__):
                    token = lore.CancellationToken()
                    calls = 0

                    def cancel(batch: object) -> None:
                        nonlocal calls
                        calls += 1
                        token.cancel()

                    with self.assertRaises(lore.CancelledError):
                        scan(cancel, batch_size=1, cancel=token)
                    self.assertEqual(calls, 1)
                    self.assertEqual(view.status().symbols, 8)

    def test_empty_file(self) -> None:
        (self.work / "empty.ts").touch()
        lore.index_codebase(self.work, db_path=self.db, run_indexers=False)
        groups = (lore.Group("empty", lore.Scope(files=("empty.ts",))),)
        with lore.Index.open(self.db) as index, index.snapshot() as view:
            request = lore.DependencyRequest(lore.Projection("partition", groups=groups))
            graph = view.dependency_graph(request)
            self.assertEqual(graph.coverage.unindexed_files, ("empty.ts",))
            self.assertEqual(graph.condensation.components, ((lore.VertexId("group", "empty"),),))
            self.assertEqual(graph.total.weight, 0)
