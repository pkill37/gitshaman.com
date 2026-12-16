"""Black-box tests: only the C executable, Python's stdlib and Git are required."""
import hashlib
import json
import os
import signal
from contextlib import closing
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
BINARY = (HERE.parent / os.environ.get("INDEXER_BINARY", "build/gitshaman-indexer")).resolve()
FIXTURES = HERE / "fixtures"


def sha(data):
    if isinstance(data, str):
        data = data.encode()
    return hashlib.sha256(data).hexdigest()


def rpc(messages):
    process = subprocess.run(
        [str(BINARY)], input="".join(json.dumps(m) + "\n" for m in messages),
        capture_output=True, text=True, timeout=90,
    )
    if process.returncode:
        raise AssertionError(process.stderr)
    if process.stderr:
        # Sanitizer output must fail tests even when its default exit status is zero.
        raise AssertionError(process.stderr)
    return [json.loads(line) for line in process.stdout.splitlines()]


def parse(path, content):
    response = rpc([{"op": "parse", "request": {"path": path, "content": content}}])[0]
    if "error" in response:
        raise AssertionError(response)
    return response["result"]


def artifact_identity(manifest):
    return {key: manifest[key] for key in (
        "version", "extractor", "documentCount", "averageLength", "languages",
        "postings", "documents", "graph", "entities",
    )}


def read_block(output, reference):
    data = (output / "blocks" / reference["hash"]).read_bytes()
    assert len(data) == reference["size"]
    assert sha(data) == reference["hash"]
    return data


def read_documents(output, manifest):
    return [d for ref in manifest["documents"].values() for d in json.loads(read_block(output, ref))]


def read_calls(output, manifest):
    calls = {}
    for ref in manifest["graph"].values():
        for call in json.loads(read_block(output, ref)):
            calls[(call["path"], call["byte"])] = call
    return list(calls.values())


def decode_postings(data):
    assert data[:4] == b"GSP2"
    offset = 4

    def integer():
        nonlocal offset
        value = 0
        for shift in range(0, 35, 7):
            byte = data[offset]
            offset += 1
            value |= (byte & 127) << shift
            if byte < 128:
                return value
        raise AssertionError("overflow")

    def string():
        nonlocal offset
        n = integer()
        value = data[offset:offset+n].decode()
        offset += n
        return value

    result = {}
    for _ in range(integer()):
        term = string()
        result[term] = [(string(), integer()) for _ in range(integer())]
    assert offset == len(data)
    return result


class IndexerTest(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="c-indexer-")
        self.addCleanup(self.temporary.cleanup)
        self.base = Path(self.temporary.name)
        self.root = self.base / "source"
        self.root.mkdir()
        self.counter = 0

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content.encode() if isinstance(content, str) else content)

    def request(self, names=None, **options):
        self.counter += 1
        if names is None:
            names = sorted(str(p.relative_to(self.root)) for p in self.root.rglob("*") if p.is_file() and not p.name.startswith("._"))
        request = {
            "root": str(self.root), "output": str(self.base / f"output-{self.counter}"),
            "cache": str(self.base / "cache"), "signature": "test-snapshot",
            "files": [{"path": name, "hash": sha((self.root / name).read_bytes())} for name in names],
        }
        request.update(options)
        return request

    def build(self, request=None, **options):
        if request is None:
            request = self.request(**options)
        result = rpc([{"id": 7, "op": "build", "request": request}])[0]
        self.assertEqual(result["id"], 7)
        self.assertNotIn("error", result, result)
        return Path(request["output"]), result["result"]

    def error(self, request, pattern):
        result = rpc([{"op": "build", "request": request}])[0]
        self.assertRegex(result["error"], pattern)
        self.assertFalse((Path(request["output"]) / "manifest.json").exists())

    def test_version_and_protocol_error_recovery(self):
        version = json.loads(subprocess.check_output([str(BINARY), "--version"]))
        self.assertEqual(version, {"version": 2, "extractor": "tree-sitter-v2.1"})
        process = subprocess.run([str(BINARY)], input='bad\n{"id":2,"op":"missing"}\n{"id":3,"op":"version"}\n', text=True, capture_output=True)
        replies = [json.loads(line) for line in process.stdout.splitlines()]
        self.assertIn("error", replies[0])
        self.assertEqual(replies[1]["id"], 2)
        self.assertEqual(replies[2]["result"], version)

    def test_parser_matches_golden_records(self):
        # C++ records include class definitions and their enclosing method scopes.
        samples = json.loads((FIXTURES / "parser-golden.json").read_text())
        responses = rpc([{"op": "parse", "request": s["request"]} for s in samples])
        for sample, response in zip(samples, responses):
            with self.subTest(path=sample["request"]["path"]):
                self.assertEqual(response.get("result"), sample["expected"])

    def test_all_grammars_extract_symbols(self):
        samples = {
            "c": "int answer(void) { return 42; }",
            "cpp": "namespace App { int answer() { return 42; } }",
            "rs": "pub fn answer() -> i32 { 42 }",
            "py": "def answer():\n    return 42\n",
            "go": "package app\nfunc answer() int { return 42 }",
            "java": "class App { public int answer() { return 42; } }",
            "js": "export function answer() { return 42; }",
            "ts": "export function answer(): number { return 42; }",
            "tsx": "export function answer() { return <div/>; }",
            "php": "<?php function answer() { return 42; }",
        }
        for ext, source in samples.items():
            with self.subTest(language=ext):
                record = parse("sample." + ext, source)
                self.assertTrue(any(d["name"] == "answer" for d in record["documents"]))
                self.assertEqual(record["diagnostics"], [])

    def test_repository_artifacts_match_rust_golden(self):
        shutil.copytree(FIXTURES / "repository", self.root, dirs_exist_ok=True)
        output, manifest = self.build()
        expected = json.loads((FIXTURES / "manifest-golden.json").read_text())
        self.assertEqual(artifact_identity(manifest), expected)
        for group in ("postings", "documents", "graph"):
            for reference in manifest[group].values():
                read_block(output, reference)
        catalog = json.loads(read_block(output, manifest["entities"]))
        self.assertTrue(catalog["calls"])
        ids = {d["id"] for d in catalog["documents"]}
        self.assertTrue(all(c["source"] in ids and c["target"] in ids for c in catalog["calls"]))
        self.assertEqual(json.loads((output / "manifest.json").read_text()), manifest)

    def test_source_spool_and_sqlite_are_consistent(self):
        self.write("nested/a.ts", "export function first() { return 1; }\n")
        self.write("b.txt", "Unicode: héllo 世界\n")
        self.write("empty", "")
        request = self.request(selectTextFiles=True)
        request["files"] = [{"path": f["path"]} for f in reversed(request["files"])]
        output, manifest = self.build(request)
        with sqlite3.connect(output / "build.sqlite") as db:
            rows = db.execute("SELECT Path,Hash,ContentOffset,ContentLength FROM Files ORDER BY Path").fetchall()
            self.assertEqual(db.execute("PRAGMA integrity_check").fetchone()[0], "ok")
        spool = (output / "source-content.bin").read_bytes()
        for name, digest, offset, length in rows:
            source = (self.root / name).read_bytes()
            self.assertEqual(spool[offset:offset+length], source)
            self.assertEqual(digest, sha(source))
        self.assertEqual(manifest["stats"]["sourceBytes"], len(spool))
        self.assertEqual(manifest["stats"]["fileCount"], 3)

    def test_identifier_terms_and_binary_postings(self):
        self.write("api.c", "int verifyHTTPToken(int snake_case) { return snake_case; }\n")
        output, manifest = self.build()
        postings = {}
        for ref in manifest["postings"].values():
            postings.update(decode_postings(read_block(output, ref)))
        for term in ("verifyhttptoken", "verify", "http", "token", "snake_case", "snake", "case"):
            self.assertIn(term, postings)
        for term, values in postings.items():
            partition = sha(term)[:2]
            self.assertIn(partition, manifest["postings"])
            self.assertTrue(all(count > 0 and len(doc) == 64 for doc, count in values))

    def test_calls_resolve_imports_but_not_shadowed_or_unknown_receivers(self):
        self.write("a.ts", "export function verify() { return 1; }\n")
        self.write("b.ts", "import { verify as check } from './a';\nexport function auth() { return check(); }\nexport function shadow(check: () => number) { return check(); }\nexport function unknown(obj: any) { return obj.verify(); }\n")
        output, manifest = self.build()
        docs = {d["id"]: d for d in read_documents(output, manifest)}
        calls = {docs[c["source"]]["name"]: c for c in read_calls(output, manifest)}
        self.assertEqual(docs[calls["auth"]["target"]]["name"], "verify")
        self.assertIsNone(calls["shadow"]["target"])
        self.assertIn("shadowed", calls["shadow"]["evidence"])
        self.assertIsNone(calls["unknown"]["target"])
        self.assertEqual(manifest["stats"]["edgeCount"], 1)

    def test_c_includes_do_not_export_static_functions(self):
        self.write("api.h", "static int hidden(void) { return 0; }\nint visible(void) { return 1; }\n")
        self.write("main.c", '#include "api.h"\nint main(void) { return hidden() + visible(); }\n')
        output, manifest = self.build()
        calls = {c["name"]: c for c in read_calls(output, manifest)}
        self.assertIsNone(calls["hidden"]["target"])
        self.assertIsNotNone(calls["visible"]["target"])

    def test_call_resolution_across_batches_and_files(self):
        self.write("api.h", "int visible(void) { return 1; }\n")
        self.write("other.h", "int visible(void) { return 2; }\n")
        for name, header, count in (("a.c", "api.h", 300), ("b.c", "other.h", 270)):
            self.write(name, f'#include "{header}"\nint caller(void) {{\n' +
                       "visible();\n" * count + "return 0;\n}\n")
        output, manifest = self.build()
        calls = read_calls(output, manifest)
        docs = {doc["id"]: doc for doc in read_documents(output, manifest)}
        self.assertEqual(len(calls), 570)
        self.assertTrue(all(docs[call["target"]]["path"] ==
                            ("api.h" if call["path"] == "a.c" else "other.h") for call in calls))
        self.assertEqual(manifest["stats"]["edgeCount"], 570)

    def test_warm_cache_edits_renames_and_deletions(self):
        self.write("a.ts", "export function before() { return 1; }")
        self.write("b.rs", "pub fn retained() -> i32 { 2 }")
        self.write("deleted.py", "def removed():\n    return 3\n")
        _, original = self.build()
        _, warm = self.build()
        self.assertEqual(warm["stats"]["reusedFiles"], 3)
        self.assertEqual(warm["stats"]["parsedFiles"], 0)
        self.assertEqual(artifact_identity(original), artifact_identity(warm))
        self.write("a.ts", "export function after() { return 4; }")
        (self.root / "b.rs").rename(self.root / "renamed.rs")
        (self.root / "deleted.py").unlink()
        output, incremental = self.build()
        _, fresh = self.build(force=True)
        self.assertEqual(artifact_identity(incremental), artifact_identity(fresh))
        symbols = {(d["name"], d["path"]) for d in read_documents(output, incremental)}
        self.assertIn(("retained", "renamed.rs"), symbols)
        self.assertNotIn(("before", "a.ts"), symbols)
        self.assertNotIn(("removed", "deleted.py"), symbols)

    def test_disabled_parser_cache_preserves_artifacts_without_cache_io(self):
        self.write("main.c", "int answer(void) { return 42; }\n")
        output, uncached = self.build(skipParserCache=True)
        self.assertFalse((self.base / "cache").exists())
        self.assertEqual(uncached["stats"]["parsedFiles"], 1)
        self.assertEqual(uncached["stats"]["reusedFiles"], 0)
        _, cached = self.build()
        self.assertEqual(artifact_identity(uncached), artifact_identity(cached))
        cache_files = {p: p.read_bytes() for p in (self.base / "cache").rglob("*") if p.is_file()}
        _, again = self.build(skipParserCache=True)
        self.assertEqual(again["stats"]["parsedFiles"], 1)
        self.assertEqual(again["stats"]["reusedFiles"], 0)
        self.assertEqual(cache_files, {p: p.read_bytes() for p in cache_files})
        self.assertTrue(read_documents(output, uncached))

    def test_cache_legacy_flat_layout_and_corruption(self):
        content = "export function alpha() { return 1; }"
        self.write("a.ts", content)
        _, original = self.build()
        key = sha(b"tree-sitter-v2.1:records-v1\0a.ts\0" + sha(content).encode())
        cache = self.base / "cache" / key[:2] / key
        record = json.loads(cache.read_text())
        for mutation in ("{", json.dumps({**record, "path": "wrong"}), json.dumps({**record, "hash": "wrong"}), json.dumps({**record, "documents": [] , "calls": None})):
            cache.write_text(mutation)
            _, rebuilt = self.build()
            self.assertEqual(rebuilt["stats"]["parsedFiles"], 1)
            self.assertEqual(artifact_identity(rebuilt), artifact_identity(original))
        cache.rename(cache.parent.parent / key)
        _, warm = self.build()
        self.assertEqual(warm["stats"]["reusedFiles"], 1)

    def test_stale_hash_is_rejected_even_with_cache(self):
        self.write("a.ts", "export function before() { return 0; }")
        self.build()
        for selected in (False, True):
            request = self.request(selectTextFiles=selected)
            self.write("a.ts", (self.root / "a.ts").read_text() + "\n// changed")
            self.error(request, "Source changed during analysis")

    def test_text_selection_skips_binary_missing_fifo_directory_and_symlinks(self):
        self.write("a.ts", "export const value = 1;")
        self.write("empty", "")
        self.write("binary", b"\x00binary")
        (self.root / "directory").mkdir()
        os.mkfifo(self.root / "fifo")
        (self.root / "link.ts").symlink_to(self.root / "a.ts")
        files = [{"path": name} for name in ("a.ts", "empty", "binary", "missing", "directory", "fifo", "link.ts")]
        _, selected = self.build(files=files, selectTextFiles=True)
        self.assertEqual(selected["stats"]["fileCount"], 2)
        self.assertEqual(selected["stats"]["skippedFiles"], 5)

    def test_selection_does_not_skip_resource_or_io_errors(self):
        request = self.request(files=[{"path": "x.ts", "hash": sha("")}])
        self.error(request, "cannot be opened")
        # With a supplied hash, disappearance must fail even in selection mode.
        request = self.request(files=[{"path": "x.ts", "hash": sha("")}], selectTextFiles=True)
        self.error(request, "cannot be opened")

    def test_literal_backslashes_in_source_paths(self):
        paths = (
            r"frameworks/compile/slang/tests/P_str_escape/str\\escape.rscript",
            r"nested\directory/file\name.ts",
        )
        content = "export function literalBackslash() { return 1; }"
        for path in paths:
            self.write(path, content)
        for selected in (False, True):
            with self.subTest(selectTextFiles=selected):
                files = [{"path": path} for path in paths] if selected else self.request()["files"]
                output, manifest = self.build(files=files, selectTextFiles=selected)
                self.assertEqual(manifest["stats"]["fileCount"], len(paths))
                self.assertTrue(any(d["path"] == paths[1] and d["name"] == "literalBackslash"
                                    for d in read_documents(output, manifest)))
                if selected:
                    self.assertEqual((output / "source-content.bin").read_bytes(),
                                     (content * len(paths)).encode())

    def test_unsafe_paths_never_publish(self):
        for path in ("", "../escape.ts", "/absolute.ts", "a/../../b.ts", "a//b", "./a.ts", "a/", "a/../b.ts", "a/./b.ts"):
            with self.subTest(path=path):
                self.error(self.request(files=[{"path": path, "hash": sha("")}]), "Unsafe source path")
        response = rpc([{"op": "parse", "request": {"path": "nul\0.ts", "content": ""}}])[0]
        self.assertIn("NUL", response["error"])

    def test_symlinked_parent_cannot_escape_source_root(self):
        outside = self.base / "outside"
        outside.mkdir()
        (outside / "secret.ts").write_text("export function secret() { return 1; }")
        (self.root / "nested").symlink_to(outside, target_is_directory=True)
        self.error(self.request(files=[{"path": "nested/secret.ts", "hash": sha((outside / "secret.ts").read_bytes())}]), "Source escapes snapshot")

    def test_invalid_utf8_records_diagnostic_and_preserves_original_hash(self):
        self.write("bad.ts", b"// invalid \xff\nexport function valid() { return 1; }")
        output, manifest = self.build(selectTextFiles=True)
        self.assertEqual(manifest["stats"]["diagnosticFiles"], 1)
        self.assertTrue(any(d["name"] == "valid" for d in read_documents(output, manifest)))
        self.assertEqual((output / "source-content.bin").read_bytes(), (self.root / "bad.ts").read_bytes())
        _, warm = self.build()
        self.assertEqual(warm["stats"]["reusedFiles"], 1)
        self.assertEqual(warm["stats"]["diagnosticFiles"], 1)

    def test_empty_repository_and_parse(self):
        output, manifest = self.build()
        self.assertEqual(manifest["documentCount"], 0)
        self.assertEqual(manifest["averageLength"], 0)
        self.assertEqual(manifest["languages"], [])
        self.assertEqual(json.loads(read_block(output, manifest["entities"])), {"documents": [], "calls": []})
        self.assertEqual(parse("empty.txt", "")["documents"], [])

    def test_large_utf8_source_chunks_cover_all_source(self):
        source = "// 世界 héllo\n" * 1000 + "int beyond_limit(void) { return 42; }\n"
        record = parse("large.c", source)
        docs = record["documents"]
        self.assertTrue(any(d["name"] == "beyond_limit" and d["startLine"] == 1001 for d in docs))
        data = source.encode()
        coverage = bytearray(len(data))
        for doc in docs:
            self.assertLessEqual(doc["endByte"] - doc["startByte"], 8192)
            content = data[doc["startByte"]:doc["endByte"]]
            self.assertEqual(content.decode(), doc["content"])
            self.assertEqual(sha(content), doc["contentHash"])
            coverage[doc["startByte"]:doc["endByte"]] = b"\x01" * len(content)
        self.assertTrue(all(covered or chr(byte).isspace() for byte, covered in zip(data, coverage)))

    def test_function_chunks_keep_primary_parent_and_stable_identity(self):
        source = "int giant(void) {\n" + "  // line\n" * 2000 + "  return 42;\n}\n"
        record = parse("giant.c", source)
        docs = [d for d in record["documents"] if d["name"] == "giant"]
        self.assertGreater(len(docs), 1)
        primary = next(d for d in docs if d["parentId"] is None)
        self.assertTrue(all(d["parentId"] == primary["id"] for d in docs if d is not primary))
        self.assertEqual(primary["id"], sha(b"giant.c\0giant\0int giant(void)"))

    def test_more_than_5000_files_and_symbol_after_64k(self):
        for i in range(5001):
            self.write(f"file{i}.c", f"int symbol{i}(void) {{ return {i}; }}\n")
        self.write("large.c", "/* padding */\n" * 6000 + "int beyond_limit(void) { return 42; }\n")
        output, manifest = self.build()
        self.assertEqual(manifest["stats"]["fileCount"], 5002)
        self.assertEqual(manifest["stats"]["symbolCount"], 5002)
        self.assertTrue(any(d["name"] == "beyond_limit" and d["startLine"] == 6001 for d in read_documents(output, manifest)))

    def test_order_and_workers_parameter_do_not_change_artifacts(self):
        self.write("a.ts", "export function alpha() { return 1; }")
        self.write("b.ts", "import { alpha } from './a'; export function beta() { return alpha(); }")
        a, serial = self.build(workers=1, selectTextFiles=True)
        request = self.request(workers=16, force=True, selectTextFiles=True)
        request["files"].reverse()
        b, parallel = self.build(request)
        self.assertEqual(artifact_identity(serial), artifact_identity(parallel))
        self.assertEqual((a / "source-content.bin").read_bytes(), (b / "source-content.bin").read_bytes())

    def test_failed_build_does_not_poison_next_rpc(self):
        self.write("a.ts", "export function alpha() { return 1; }")
        invalid = self.request(files=[{"path": "../bad", "hash": sha("")}])
        valid = self.request()
        responses = rpc([{"id": "bad", "op": "build", "request": invalid}, {"id": "ok", "op": "build", "request": valid}])
        self.assertIn("error", responses[0])
        self.assertEqual(responses[1]["result"]["stats"]["fileCount"], 1)
        self.assertEqual(responses[1]["id"], "ok")

    def test_sha256_padding_boundaries(self):
        for size in (0, 1, 55, 56, 63, 64, 65, 127, 128, 129, 10000):
            with self.subTest(bytes=size):
                content = "x" * size
                self.assertEqual(parse("hash.txt", content)["hash"], sha(content))

    def test_cli_excludes_destinations_and_mac_metadata(self):
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        self.write("main.c", "int main(void) { return 0; }")
        for path in ("out/stale.txt", "cache/stale.txt", "._metadata", "nested/._metadata", "__MACOSX/metadata", ".DS_Store"):
            self.write(path, "not repository source")
        output = self.root / "out"
        cache = self.root / "cache"
        process = subprocess.run([str(BINARY), "index", str(self.root), str(output), str(cache)], capture_output=True, text=True, timeout=30)
        self.assertEqual(process.returncode, 0, process.stderr)
        manifest = json.loads(process.stdout)
        self.assertEqual(manifest["stats"]["fileCount"], 1)
        self.assertEqual({d["name"] for d in read_documents(output, manifest)}, {"main"})

    def test_build_request_file_and_cli_exit_codes(self):
        self.write("a.c", "int main(void) { return 0; }")
        request = self.request()
        request_file = self.base / "request.json"
        request_file.write_text(json.dumps(request))
        process = subprocess.run([str(BINARY), "build", str(request_file)], capture_output=True, text=True)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertEqual(json.loads(process.stdout)["stats"]["symbolCount"], 1)
        repeated = subprocess.run([str(BINARY), "build", str(request_file)], capture_output=True, text=True)
        self.assertNotEqual(repeated.returncode, 0)
        self.assertIn("fresh output", repeated.stderr)
        invalid = subprocess.run([str(BINARY), "invalid"], capture_output=True)
        self.assertEqual(invalid.returncode, 2)

    def test_call_resolution_progress_reports_total(self):
        self.write("a.c", "void target(void) {}\nvoid caller(void) { target(); target(); }\n")
        for enabled in (True, False):
            with self.subTest(progress=enabled):
                request = self.request(progress=enabled)
                request_file = self.base / f"request-{enabled}.json"
                request_file.write_text(json.dumps(request))
                process = subprocess.run([str(BINARY), "build", str(request_file)], capture_output=True, text=True)
                self.assertEqual(process.returncode, 0, process.stderr)
                if enabled:
                    self.assertIn("Resolve call targets: 0/2 calls", process.stderr)
                    self.assertIn("Resolve call targets: 2/2 calls", process.stderr)
                else:
                    self.assertNotIn("Resolve call targets", process.stderr)

    def test_call_resolution_progress_with_no_calls(self):
        self.write("a.c", "int main(void) { return 0; }\n")
        request = self.request(progress=True)
        request_file = self.base / "request.json"
        request_file.write_text(json.dumps(request))
        process = subprocess.run([str(BINARY), "build", str(request_file)], capture_output=True, text=True)
        self.assertEqual(process.returncode, 0, process.stderr)
        self.assertIn("Resolve call targets: 0/0 calls", process.stderr)

    def test_inserted_calls_are_visible_during_resolution(self):
        count = 3000
        self.write("a.c", "void target(void) {}\nvoid caller(void) {\n" + "target();\n" * count + "}\n")
        request = self.request(progress=True)
        request_file = self.base / "request.json"
        request_file.write_text(json.dumps(request))
        process = subprocess.Popen([str(BINARY), "build", str(request_file)], stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE, text=True)
        try:
            for line in process.stderr:
                if "Resolve call targets: 0/" in line:
                    break
            else:
                self.fail("Call resolution did not start")
            os.kill(process.pid, signal.SIGSTOP)
            os.waitpid(process.pid, os.WUNTRACED)
            self.assertFalse((Path(request["output"]) / "manifest.json").exists())
            with closing(sqlite3.connect(f"file:{request['output']}/build.sqlite?mode=ro", uri=True)) as db:
                self.assertEqual(db.execute("SELECT count(*) FROM Calls").fetchone()[0], count)
        finally:
            if process.poll() is None:
                os.kill(process.pid, signal.SIGCONT)
            stdout, stderr = process.communicate(timeout=30)
        self.assertEqual(process.returncode, 0, stderr)

    def test_git_repository_cli_handles_spaces_ignores_and_binary_files(self):
        self.write("src with spaces/a.c", "int main(void) { return 0; }\n")
        self.write(".gitignore", "ignored/\n")
        self.write("ignored/generated.c", "int secret(void) { return 0; }")
        self.write("binary.dat", b"\0binary")
        self.write("quote'file.ts", "export function quoted() { return 1; }")
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        subprocess.run(["git", "-C", str(self.root), "add", "."], check=True)
        # A tracked file deleted from the worktree is deliberately skipped.
        self.write("gone.c", "int gone(void) { return 0; }")
        subprocess.run(["git", "-C", str(self.root), "add", "gone.c"], check=True)
        (self.root / "gone.c").unlink()
        self.write("untracked.py", "def extra():\n    return 1\n")
        out = self.base / "git output"
        command = [str(BINARY), "index", str(self.root), str(out)]
        process = subprocess.run(command, capture_output=True, text=True, timeout=30)
        self.assertEqual(process.returncode, 0, process.stderr)
        manifest = json.loads(process.stdout)
        self.assertEqual(manifest["stats"]["fileCount"], 4)
        self.assertEqual(manifest["stats"]["skippedFiles"], 2)
        names = {d["name"] for d in read_documents(out, manifest)}
        self.assertTrue({"main", "quoted", "extra"}.issubset(names))
        self.assertNotIn("secret", names)
        self.assertEqual(len(manifest["signature"]), 64)
        # Unchanged content yields the same snapshot with a fresh output directory.
        command[-1] = str(self.base / "second output")
        again = subprocess.run(command, capture_output=True, text=True, timeout=30)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(json.loads(again.stdout)["signature"], manifest["signature"])


if __name__ == "__main__":
    unittest.main()
