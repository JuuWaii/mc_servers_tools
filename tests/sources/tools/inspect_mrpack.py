#!/usr/bin/env python3
"""Read-only preflight for Modrinth .mrpack / server ZIP archives.

This is the M0 import-plan prototype: it validates the archive and
modrinth.index.json, applies the server-side env/overrides rules, and emits a
plan. It NEVER extracts files, downloads mods, executes anything, or accepts
the EULA on the user's behalf.

The product importer (backend/imports, after the stack ADR) must reuse these
rules and add the staging/commit/rollback state machine.
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import stat
import sys
import unicodedata
import urllib.parse
import zipfile
from datetime import datetime, timezone

FORMAT = "modrinth-mrpack"
INDEX_NAME = "modrinth.index.json"
LOADER_KEYS = {"fabric-loader", "forge", "neoforge", "quilt-loader"}
MRPACK_DOWNLOAD_HOSTS = {
    "cdn.modrinth.com",
    "github.com",
    "raw.githubusercontent.com",
    "gitlab.com",
}
SIDE_VALUES = {"required", "optional", "unsupported"}
EXECUTABLE_SUFFIXES = (
    ".jar", ".sh", ".command", ".bat", ".cmd", ".ps1", ".exe", ".dylib", ".so",
)

DEFAULT_LIMITS = {
    "max_entries": 20_000,
    "max_file_uncompressed": 512 * 1024 * 1024,
    "max_total_uncompressed": 4 * 1024 * 1024 * 1024,
    "max_total_ratio": 200.0,
    "max_per_file_ratio": 100.0,
    "per_file_ratio_min_size": 1024 * 1024,
    "reserve_bytes": 256 * 1024 * 1024,
}


def _norm_join(name: str):
    """Normalise a ZIP/index path to a safe relative POSIX path, or raise."""
    if not isinstance(name, str) or not name:
        raise ValueError("empty path")
    if "\x00" in name or any(ord(c) < 32 for c in name):
        raise ValueError("control character in path")
    if len(name.encode("utf-8")) > 1024:
        raise ValueError("path too long")
    # Treat backslashes as separators, then validate as POSIX.
    raw = name.replace("\\", "/")
    if raw.startswith("/"):
        raise ValueError("absolute path")
    if len(raw) >= 2 and raw[1] == ":" and raw[0].isalpha():
        raise ValueError("drive-letter path")
    if raw.startswith("~"):
        raise ValueError("home-relative path")
    norm = unicodedata.normalize("NFC", raw)
    parts = [p for p in norm.split("/") if p not in ("", ".")]
    if any(p == ".." for p in parts):
        raise ValueError("path traversal segment")
    if not parts:
        raise ValueError("empty normalised path")
    return "/".join(parts)


def _validate_download_url(url: str, allowed_hosts):
    p = urllib.parse.urlsplit(url)
    if p.scheme != "https":
        return "download URL must be https"
    if p.username or p.password:
        return "credentials in download URL"
    if p.port not in (None, 443):
        return f"non-443 port in download URL: {p.port}"
    try:
        ipaddress.ip_address(p.hostname or "")
        return "IP literal in download URL"
    except ValueError:
        pass
    if p.hostname not in allowed_hosts:
        return f"download host not allowlisted: {p.hostname}"
    return None


def _is_symlink(info: zipfile.ZipInfo) -> bool:
    mode = (info.external_attr >> 16) & 0xFFFF
    return bool(mode) and stat.S_ISLNK(mode)


def scan_archive(zf: zipfile.ZipFile, limits=None):
    """Return (entries_summary, blockers, warnings, dir_entries)."""
    lim = dict(DEFAULT_LIMITS)
    lim.update(limits or {})
    blockers, warnings = [], []
    seen = {}
    summary = []
    dirs = set()
    total_uncompressed = 0
    total_compressed = 0
    infos = zf.infolist()
    if len(infos) > lim["max_entries"]:
        blockers.append({"code": "ARCHIVE_TOO_MANY_ENTRIES",
                         "message": f"{len(infos)} entries > {lim['max_entries']}"})
    for info in infos:
        name = info.filename
        try:
            norm = _norm_join(name)
        except ValueError as e:
            blockers.append({"code": "ARCHIVE_UNSAFE_PATH",
                             "message": f"{name!r}: {e}"})
            continue
        if info.is_dir():
            dirs.add(norm)
            continue
        if _is_symlink(info):
            blockers.append({"code": "ARCHIVE_SYMLINK",
                             "message": f"{name}: symlink entry refused"})
            continue
        if stat.S_ISCHR((info.external_attr >> 16) & 0xFFFF) or \
           stat.S_ISBLK((info.external_attr >> 16) & 0xFFFF) or \
           stat.S_ISFIFO((info.external_attr >> 16) & 0xFFFF):
            blockers.append({"code": "ARCHIVE_SPECIAL_FILE",
                             "message": f"{name}: special file refused"})
            continue
        if info.flag_bits & 0x1:
            blockers.append({"code": "ARCHIVE_ENCRYPTED",
                             "message": f"{name}: encrypted entry refused"})
            continue
        if info.file_size > lim["max_file_uncompressed"]:
            blockers.append({"code": "ARCHIVE_ENTRY_TOO_LARGE",
                             "message": f"{name}: {info.file_size} bytes > limit"})
        total_uncompressed += info.file_size
        total_compressed += info.compress_size
        key = norm.casefold()
        if key in seen:
            blockers.append({
                "code": "ARCHIVE_DUPLICATE_PATH",
                "message": f"{name!r} collides with {seen[key]!r} after NFC/casefold",
            })
        else:
            seen[key] = name
        if info.file_size >= lim["per_file_ratio_min_size"]:
            ratio = info.file_size / max(info.compress_size, 1)
            if ratio > lim["max_per_file_ratio"]:
                warnings.append({
                    "code": "ARCHIVE_HIGH_PER_FILE_RATIO",
                    "message": f"{name}: ratio {ratio:.0f}:1",
                    "detail": {"entry": norm, "ratio": round(ratio, 1)},
                })
        summary.append({
            "name": norm,
            "size": info.file_size,
            "compressed": info.compress_size,
            "dir": False,
        })
    if total_uncompressed > lim["max_total_uncompressed"]:
        blockers.append({"code": "ARCHIVE_TOO_LARGE",
                         "message": f"total uncompressed {total_uncompressed} > limit"})
    if total_uncompressed > 10 * 1024 * 1024:
        total_ratio = total_uncompressed / max(total_compressed, 1)
        if total_ratio > lim["max_total_ratio"]:
            blockers.append({
                "code": "ARCHIVE_BOMB_SUSPECTED",
                "message": f"total compression ratio {total_ratio:.0f}:1 > {lim['max_total_ratio']:.0f}:1",
            })
    return summary, blockers, warnings, dirs


def _read_text(zf, name, limit=8192):
    with zf.open(name) as f:
        data = f.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f"{name} too large to inspect")
    return data.decode("utf-8")


def _eula_state(text: str):
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        if k.strip().lower() == "eula":
            return v.strip().lower()
    return None


def analyze(path, allowed_download_hosts=None, limits=None):
    opts = {"allowed_download_hosts": set(MRPACK_DOWNLOAD_HOSTS)}
    if allowed_download_hosts:
        opts["allowed_download_hosts"] |= set(allowed_download_hosts)
    lim = dict(DEFAULT_LIMITS)
    lim.update(limits or {})
    path = os.path.abspath(path)
    blockers, warnings = [], []
    plan = {
        "format": FORMAT,
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "source": {"kind": "file", "path": path},
        "trust": "manual-unverified",
        "archive": {},
        "game": {},
        "loader": {},
        "files": [],
        "skipped": [],
        "overrides": {"base": [], "server": [], "clientIgnored": [],
                      "eulaFile": False, "eulaValue": None},
        "warnings": warnings,
        "blockers": blockers,
        "estimated": {},
    }
    if not os.path.isfile(path):
        blockers.append({"code": "ARCHIVE_NOT_FOUND", "message": path})
        return plan
    size = os.path.getsize(path)
    plan["archive"] = {"path": path, "size": size}
    if size > lim["max_total_uncompressed"]:
        blockers.append({"code": "ARCHIVE_TOO_LARGE", "message": "archive size over limit"})
        return plan
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    plan["archive"]["sha256"] = h.hexdigest()

    try:
        zf = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError) as e:
        blockers.append({"code": "ARCHIVE_INVALID", "message": str(e)})
        return plan
    with zf:
        try:
            summary, blockers2, warnings2, _dirs = scan_archive(zf, lim)
        except (zipfile.BadZipFile, OSError, ValueError) as e:
            blockers.append({"code": "ARCHIVE_INVALID", "message": str(e)})
            return plan
        blockers.extend(blockers2)
        warnings.extend(warnings2)
        names = {e["name"] for e in summary}
        if INDEX_NAME not in names:
            blockers.append({"code": "MRPACK_INDEX_MISSING",
                             "message": "modrinth.index.json not found at archive root"})
            return plan
        try:
            index_text = _read_text(zf, INDEX_NAME, limit=8 * 1024 * 1024)
            index = json.loads(index_text)
        except (ValueError, UnicodeDecodeError, KeyError) as e:
            blockers.append({"code": "MRPACK_INDEX_INVALID", "message": str(e)})
            return plan

        # ---- overrides layers ----
        for e in summary:
            n = e["name"]
            layer = None
            rel = None
            for prefix, tag in (("overrides/", "base"),
                                ("server-overrides/", "server"),
                                ("client-overrides/", "client")):
                if n.startswith(prefix):
                    layer, rel = tag, n[len(prefix):]
                    break
            if layer is None:
                if n != INDEX_NAME:
                    warnings.append({
                        "code": "ARCHIVE_IGNORED_ENTRY",
                        "message": f"{n}: not an override or index, ignored",
                    })
                continue
            target = plan["overrides"]["base" if layer == "base" else
                                     "server" if layer == "server" else "clientIgnored"]
            target.append({"path": rel, "size": e["size"]})
            base = os.path.basename(rel).casefold()
            if base == "eula.txt" and layer in ("base", "server"):
                plan["overrides"]["eulaFile"] = True
                try:
                    val = _eula_state(_read_text(zf, n))
                    plan["overrides"]["eulaValue"] = val
                    if val == "true":
                        warnings.append({
                            "code": "PACK_EULA_TRUE",
                            "message": "整合包自带 eula=true；导入器不得代签，启动前必须由用户明确同意",
                        })
                except (ValueError, UnicodeDecodeError):
                    warnings.append({"code": "PACK_EULA_UNREADABLE",
                                     "message": f"{n}: cannot parse eula.txt"})
            if layer in ("base", "server") and base.endswith(EXECUTABLE_SUFFIXES):
                warnings.append({
                    "code": "OVERRIDE_EXECUTABLE",
                    "message": f"{n}: binary/executable in overrides; never run automatically",
                })

        # ---- index schema ----
        if not isinstance(index, dict):
            blockers.append({"code": "MRPACK_INDEX_INVALID",
                             "message": "index root must be an object"})
            return plan
        if index.get("formatVersion") != 1:
            blockers.append({
                "code": "UNSUPPORTED_FORMAT_VERSION",
                "message": f"formatVersion={index.get('formatVersion')!r}, only 1 supported",
            })
        if index.get("game") != "minecraft":
            blockers.append({"code": "UNSUPPORTED_GAME",
                             "message": f"game={index.get('game')!r}"})
        for key in ("versionId", "name"):
            if not isinstance(index.get(key), str) or not index[key].strip():
                blockers.append({"code": "MRPACK_INDEX_INVALID",
                                 "message": f"missing/invalid {key}"})
        plan["name"] = index.get("name")
        plan["versionId"] = index.get("versionId")
        deps = index.get("dependencies")
        if not isinstance(deps, dict) or not isinstance(deps.get("minecraft"), str):
            blockers.append({"code": "MRPACK_DEPENDENCIES_INVALID",
                             "message": "dependencies.minecraft is required"})
        else:
            plan["game"]["minecraft"] = deps["minecraft"]
            loaders = [k for k in deps if k in LOADER_KEYS]
            unknown = [k for k in deps if k not in LOADER_KEYS and k != "minecraft"]
            if len(loaders) > 1:
                blockers.append({"code": "LOADER_CONFLICT",
                                 "message": f"multiple loaders: {sorted(loaders)}"})
            elif len(loaders) == 0:
                plan["loader"] = {"kind": "vanilla", "version": None, "resolved": False}
                warnings.append({"code": "NO_LOADER",
                                 "message": "dependencies 未声明 loader，按 Vanilla 处理"})
            else:
                k = loaders[0]
                plan["loader"] = {"kind": k, "version": deps[k], "resolved": False}
            for k in unknown:
                warnings.append({"code": "UNKNOWN_DEPENDENCY",
                                 "message": f"未知依赖键 {k}，不自动安装"})

        files = index.get("files")
        if not isinstance(files, list):
            blockers.append({"code": "MRPACK_INDEX_INVALID",
                             "message": "files must be an array"})
            return plan
        seen_paths = {}
        download_bytes = 0
        install_bytes = 0
        for i, f in enumerate(files):
            if not isinstance(f, dict):
                blockers.append({"code": "MRPACK_INDEX_INVALID",
                                 "message": f"files[{i}] not an object"})
                continue
            try:
                rel = _norm_join(f.get("path"))
            except ValueError as e:
                blockers.append({"code": "ARCHIVE_UNSAFE_PATH",
                                 "message": f"files[{i}].path: {e}"})
                continue
            key = rel.casefold()
            if key in seen_paths:
                blockers.append({"code": "MRPACK_DUPLICATE_PATH",
                                 "message": f"files[{i}] duplicates {seen_paths[key]}"})
            seen_paths[key] = rel
            env = f.get("env") if isinstance(f.get("env"), dict) else {}
            cside = env.get("client", "required")
            sside = env.get("server", "required")
            if cside not in SIDE_VALUES or sside not in SIDE_VALUES:
                blockers.append({"code": "MRPACK_ENV_INVALID",
                                 "message": f"{rel}: invalid env {env!r}"})
                continue
            if "env" not in f:
                warnings.append({"code": "ENV_UNDECLARED",
                                 "message": f"{rel}: no env, treated as both sides"})
            hashes = f.get("hashes") if isinstance(f.get("hashes"), dict) else {}
            sha1 = hashes.get("sha1")
            sha512 = hashes.get("sha512")
            if not isinstance(sha1, str) or len(sha1) != 40:
                blockers.append({"code": "HASH_MISSING",
                                 "message": f"{rel}: sha1 missing/invalid"})
                continue
            if not isinstance(sha512, str) or len(sha512) != 128:
                warnings.append({"code": "HASH_WEAK",
                                 "message": f"{rel}: sha512 missing/invalid"})
            downloads = f.get("downloads")
            if not isinstance(downloads, list) or not downloads:
                if sside != "unsupported":
                    blockers.append({"code": "DOWNLOAD_MISSING",
                                     "message": f"{rel}: no download URL"})
                downloads = []
            clean_urls = []
            for u in downloads:
                if not isinstance(u, str):
                    blockers.append({"code": "DOWNLOAD_INVALID",
                                     "message": f"{rel}: non-string URL"})
                    continue
                problem = _validate_download_url(u, opts["allowed_download_hosts"])
                if problem:
                    blockers.append({"code": "URL_NOT_ALLOWED",
                                     "message": f"{rel}: {problem}"})
                else:
                    clean_urls.append(u)
            fsize = f.get("fileSize")
            if not isinstance(fsize, int) or fsize < 0:
                warnings.append({"code": "SIZE_MISSING",
                                 "message": f"{rel}: fileSize missing/invalid"})
                fsize = 0
            if sside == "unsupported":
                action = "skip"
                reason = "server-unsupported"
            elif sside == "optional":
                action = "optional"
                reason = "server-optional"
            else:
                action = "install"
                reason = None
            entry = {
                "path": rel,
                "env": {"client": cside, "server": sside},
                "action": action,
                "size": fsize,
                "sha1": sha1,
                "sha512": sha512,
                "downloads": clean_urls,
            }
            if reason:
                plan["skipped"].append({"path": rel, "reason": reason})
            if action == "install":
                download_bytes += fsize
                install_bytes += fsize
            plan["files"].append(entry)
        base_over = sum(x["size"] for x in plan["overrides"]["base"])
        server_over = sum(x["size"] for x in plan["overrides"]["server"])
        install_bytes += base_over + server_over
        plan["estimated"] = {
            "downloadBytes": download_bytes,
            "installBytes": install_bytes,
            "diskRequired": int(install_bytes * 1.15) + lim["reserve_bytes"],
        }
    return plan


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("archive")
    ap.add_argument("--out")
    ap.add_argument("--allow-download-host", action="append", default=[])
    ap.add_argument("--max-entries", type=int)
    ap.add_argument("--max-total-uncompressed", type=int)
    ap.add_argument("--max-file-uncompressed", type=int)
    args = ap.parse_args(argv)
    limits = {}
    if args.max_entries is not None:
        limits["max_entries"] = args.max_entries
    if args.max_total_uncompressed is not None:
        limits["max_total_uncompressed"] = args.max_total_uncompressed
    if args.max_file_uncompressed is not None:
        limits["max_file_uncompressed"] = args.max_file_uncompressed
    plan = analyze(args.archive, args.allow_download_host, limits)
    text = json.dumps(plan, ensure_ascii=False, indent=2)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as f:
            f.write(text + "\n")
    print(text)
    return 0 if not plan["blockers"] else 2


if __name__ == "__main__":
    raise SystemExit(main())
