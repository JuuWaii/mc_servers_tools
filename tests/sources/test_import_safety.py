#!/usr/bin/env python3
"""M0 safety tests for the mrpack/zip preflight.

Run: python3 -m unittest discover -s tests/sources -v
No network, no extraction, no execution.
"""

from __future__ import annotations

import importlib.util
import os
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
TOOLS = Path(__file__).resolve().parent / "tools"
FIXTURES = ROOT / ".local" / "sources" / "test-work" / "fixtures"
REAL_SAMPLE = ROOT / ".local" / "sources" / "artifacts" / "server-optimization-26.3-1.0.mrpack"


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, TOOLS / filename)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


inspect_mrpack = _load("inspect_mrpack", "inspect_mrpack.py")
verify_artifact = _load("verify_artifact", "verify_artifact.py")
sys.path.insert(0, str(ROOT / "tests" / "sources" / "fixtures"))
import make_fixtures  # noqa: E402


def codes(plan):
    return {b["code"] for b in plan["blockers"]}


def warning_codes(plan):
    return {w["code"] for w in plan["warnings"]}


class MrpackSafetyTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.paths = make_fixtures.make(str(FIXTURES))

    def test_traversal_rejected(self):
        plan = inspect_mrpack.analyze(self.paths["traversal"])
        self.assertIn("ARCHIVE_UNSAFE_PATH", codes(plan))

    def test_absolute_rejected(self):
        plan = inspect_mrpack.analyze(self.paths["absolute"])
        self.assertIn("ARCHIVE_UNSAFE_PATH", codes(plan))

    def test_backslash_traversal_rejected(self):
        plan = inspect_mrpack.analyze(self.paths["backslash"])
        self.assertIn("ARCHIVE_UNSAFE_PATH", codes(plan))

    def test_symlink_rejected(self):
        plan = inspect_mrpack.analyze(self.paths["symlink"])
        self.assertIn("ARCHIVE_SYMLINK", codes(plan))

    def test_encrypted_rejected(self):
        plan = inspect_mrpack.analyze(self.paths["encrypted"])
        self.assertIn("ARCHIVE_ENCRYPTED", codes(plan))

    def test_case_collision_rejected(self):
        plan = inspect_mrpack.analyze(self.paths["casecollision"])
        self.assertIn("ARCHIVE_DUPLICATE_PATH", codes(plan))

    def test_zip_bomb_ratio_rejected(self):
        plan = inspect_mrpack.analyze(self.paths["bomb"])
        self.assertIn("ARCHIVE_BOMB_SUSPECTED", codes(plan))

    def test_entry_limit(self):
        plan = inspect_mrpack.analyze(self.paths["many"], limits={"max_entries": 10})
        self.assertIn("ARCHIVE_TOO_MANY_ENTRIES", codes(plan))

    def test_missing_index(self):
        plan = inspect_mrpack.analyze(self.paths["noindex"])
        self.assertIn("MRPACK_INDEX_MISSING", codes(plan))

    def test_valid_pack_plan(self):
        plan = inspect_mrpack.analyze(self.paths["valid"])
        self.assertEqual(plan["blockers"], [])
        self.assertEqual(len(plan["files"]), 1)
        self.assertEqual(plan["files"][0]["action"], "install")
        self.assertEqual(plan["loader"]["kind"], "fabric-loader")
        self.assertEqual(len(plan["overrides"]["base"]), 1)
        self.assertEqual(len(plan["overrides"]["server"]), 1)
        self.assertGreater(plan["estimated"]["diskRequired"], 0)

    def test_pack_eula_true_is_warning_not_acceptance(self):
        plan = inspect_mrpack.analyze(self.paths["eula"])
        self.assertTrue(plan["overrides"]["eulaFile"])
        self.assertEqual(plan["overrides"]["eulaValue"], "true")
        self.assertIn("PACK_EULA_TRUE", warning_codes(plan))
        self.assertEqual(plan["blockers"], [])

    def test_client_only_file_skipped(self):
        plan = inspect_mrpack.analyze(self.paths["clientonly"])
        actions = {f["path"]: f["action"] for f in plan["files"]}
        self.assertEqual(actions["mods/clientonly.jar"], "skip")
        self.assertIn("mods/clientonly.jar",
                      {s["path"] for s in plan["skipped"]})

    def test_non_allowlisted_download_host_blocked(self):
        plan = inspect_mrpack.analyze(self.paths["badurl"])
        self.assertIn("URL_NOT_ALLOWED", codes(plan))

    def test_url_policy(self):
        ok = "https://piston-data.mojang.com/v1/objects/x/server.jar"
        self.assertEqual(verify_artifact.validate_url(ok)[1], [])
        for bad in (
            "http://piston-data.mojang.com/x",
            "https://127.0.0.1/x",
            "https://169.254.169.254/latest/meta-data",
            "https://user:pass@piston-data.mojang.com/x",
            "https://evil.example/x",
            "https://piston-data.mojang.com:8443/x",
        ):
            with self.subTest(url=bad):
                self.assertTrue(verify_artifact.validate_url(bad)[1])

    @unittest.skipUnless(REAL_SAMPLE.exists(),
                         "real Modrinth sample not downloaded")
    def test_real_modrinth_sample(self):
        plan = inspect_mrpack.analyze(str(REAL_SAMPLE))
        self.assertEqual(plan["blockers"], [])
        self.assertEqual(len(plan["files"]), 11)
        self.assertTrue(all(f["action"] == "install" for f in plan["files"]))
        self.assertEqual(plan["game"]["minecraft"], "26.3")
        self.assertEqual(plan["loader"]["kind"], "fabric-loader")
        self.assertEqual(plan["loader"]["version"], "0.20.1")
        self.assertEqual(plan["overrides"]["eulaValue"], "true")
        self.assertIn("PACK_EULA_TRUE", warning_codes(plan))


if __name__ == "__main__":
    unittest.main(verbosity=2)
