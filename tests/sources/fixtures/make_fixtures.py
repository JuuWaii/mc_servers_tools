#!/usr/bin/env python3
"""Generate malicious/edge-case ZIP fixtures for tests/sources/test_import_safety.py.

Only creates local files under the given output directory (default:
<repo>/.local/sources/test-work/fixtures). Never extracts anything.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import zipfile

DEMO_BODY = b"demo-mod-bytes"
DEMO_SHA1 = hashlib.sha1(DEMO_BODY).hexdigest()
DEMO_SHA512 = hashlib.sha512(DEMO_BODY).hexdigest()

DEMO_INDEX = {
    "formatVersion": 1,
    "game": "minecraft",
    "versionId": "1.0.0",
    "name": "Fixture Pack",
    "files": [
        {
            "path": "mods/demo.jar",
            "hashes": {"sha1": DEMO_SHA1, "sha512": DEMO_SHA512},
            "env": {"client": "required", "server": "required"},
            "downloads": ["https://cdn.modrinth.com/data/demo/versions/1/demo.jar"],
            "fileSize": len(DEMO_BODY),
        }
    ],
    "dependencies": {"minecraft": "26.3", "fabric-loader": "0.20.1"},
}


def _write(path, entries):
    with zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED) as zf:
        for item in entries:
            if isinstance(item, tuple):
                name, data = item[0], item[1]
                info = zipfile.ZipInfo(name)
                info.compress_type = zipfile.ZIP_DEFLATED
                if len(item) > 2 and item[2] == "symlink":
                    info.create_system = 3
                    info.external_attr = (0o120777 << 16)
                if len(item) > 3 and item[3] == "encrypted":
                    info.flag_bits |= 0x1
                zf.writestr(info, data)
            else:
                zf.writestr(item, b"")
    return path


def _mark_encrypted(path):
    """zipfile.writestr resets flag_bits; set the encrypted bit in the central
    directory so the preflight sees a genuinely flagged entry."""
    with open(path, "rb") as f:
        data = bytearray(f.read())
    i = data.find(b"PK\x01\x02")
    while i != -1:
        data[i + 8] |= 0x01
        i = data.find(b"PK\x01\x02", i + 4)
    with open(path, "wb") as f:
        f.write(data)
    return path


def make(out_dir):
    os.makedirs(out_dir, exist_ok=True)
    paths = {}
    paths["traversal"] = _write(os.path.join(out_dir, "traversal.zip"),
                                [("../evil.txt", b"x")])
    paths["absolute"] = _write(os.path.join(out_dir, "absolute.zip"),
                               [("/tmp/evil.txt", b"x")])
    paths["backslash"] = _write(os.path.join(out_dir, "backslash.zip"),
                                [("..\\evil.txt", b"x")])
    paths["symlink"] = _write(os.path.join(out_dir, "symlink.zip"),
                              [("link", b"/etc/passwd", "symlink")])
    paths["encrypted"] = _mark_encrypted(_write(
        os.path.join(out_dir, "encrypted.zip"),
        [("modrinth.index.json",
          json.dumps(DEMO_INDEX).encode(), None, "encrypted")]))
    paths["casecollision"] = _write(
        os.path.join(out_dir, "casecollision.zip"),
        [("modrinth.index.json", json.dumps(DEMO_INDEX).encode()),
         ("mods/Mod.jar", b"x"), ("mods/mod.jar", b"y")])
    paths["bomb"] = _write(os.path.join(out_dir, "bomb.zip"),
                           [("modrinth.index.json", json.dumps(DEMO_INDEX).encode()),
                            ("overrides/config/zeros.bin", b"\0" * (12 * 1024 * 1024))])
    paths["many"] = _write(os.path.join(out_dir, "many.zip"),
                           [("modrinth.index.json", json.dumps(DEMO_INDEX).encode())] +
                           [(f"overrides/f{i}.txt", b"x") for i in range(30)])
    paths["valid"] = _write(
        os.path.join(out_dir, "valid.mrpack"),
        [("modrinth.index.json", json.dumps(DEMO_INDEX).encode()),
         ("overrides/config/demo.txt", b"a=1\n"),
         ("server-overrides/config/demo.txt", b"a=2\n")])
    eula_index = json.loads(json.dumps(DEMO_INDEX))
    paths["eula"] = _write(
        os.path.join(out_dir, "eula.mrpack"),
        [("modrinth.index.json", json.dumps(eula_index).encode()),
         ("overrides/eula.txt", b"eula=true\n")])
    client_index = json.loads(json.dumps(DEMO_INDEX))
    client_index["files"].append({
        "path": "mods/clientonly.jar",
        "hashes": {"sha1": "c" * 40, "sha512": "d" * 128},
        "env": {"client": "required", "server": "unsupported"},
        "downloads": ["https://cdn.modrinth.com/data/c/versions/1/c.jar"],
        "fileSize": 50,
    })
    paths["clientonly"] = _write(
        os.path.join(out_dir, "clientonly.mrpack"),
        [("modrinth.index.json", json.dumps(client_index).encode())])
    bad_url_index = json.loads(json.dumps(DEMO_INDEX))
    bad_url_index["files"][0]["downloads"] = ["https://evil.example/demo.jar"]
    paths["badurl"] = _write(
        os.path.join(out_dir, "badurl.mrpack"),
        [("modrinth.index.json", json.dumps(bad_url_index).encode())])
    no_index = _write(os.path.join(out_dir, "noindex.zip"),
                      [("overrides/config/a.txt", b"x")])
    paths["noindex"] = no_index
    return paths


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", default=os.path.join(
        os.path.dirname(__file__), "..", "..", "..", ".local", "sources",
        "test-work", "fixtures"))
    args = ap.parse_args(argv)
    paths = make(args.out)
    print(json.dumps(paths, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
