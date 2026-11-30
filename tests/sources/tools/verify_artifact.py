#!/usr/bin/env python3
"""M0 verification harness: HTTPS-only, allowlisted, redirect-checked artifact download.

This is NOT the product downloader. It exists to prove the Mojang/Paper/Purpur
download+hash loop and to pin the security rules that the backend downloader must
implement. It never executes downloaded files.

Usage example:
  python3 verify_artifact.py \
    --url https://piston-data.mojang.com/v1/objects/<sha1>/server.jar \
    --sha1 <sha1> --size 62294556 \
    --out ../../../.local/sources/artifacts/minecraft-server-26.3.jar
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import os
import socket
import ssl
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

# Hosts the M0 sources actually need. Product code should keep this per-source,
# not one global list, but the same hard checks apply.
DEFAULT_ALLOWED_HOSTS = {
    "launchermeta.mojang.com",
    "piston-meta.mojang.com",
    "piston-data.mojang.com",
    "fill.papermc.io",
    "fill-data.papermc.io",
    "api.purpurmc.org",
    "meta.fabricmc.net",
    "maven.fabricmc.net",
    "maven.minecraftforge.net",
    "files.minecraftforge.net",
    "maven.neoforged.net",
    "api.modrinth.com",
    "cdn.modrinth.com",
}

USER_AGENT = "MC-ServerTools/0.0.1 (sources verification harness)"
MAX_REDIRECTS = 5
CHUNK = 64 * 1024


def _ip_is_public(ip: ipaddress._BaseAddress) -> bool:
    return not (
        ip.is_private
        or ip.is_loopback
        or ip.is_link_local
        or ip.is_multicast
        or ip.is_reserved
        or ip.is_unspecified
    )


def validate_url(url: str, allowed_hosts=None):
    """Return (parsed, problems). No DNS performed here."""
    problems = []
    allowed = set(allowed_hosts or DEFAULT_ALLOWED_HOSTS)
    try:
        p = urllib.parse.urlsplit(url)
    except ValueError as e:
        return None, [f"malformed URL: {e}"]
    if p.scheme != "https":
        problems.append("scheme must be https")
    if p.username or p.password:
        problems.append("credentials in URL are forbidden")
    if not p.hostname:
        problems.append("missing hostname")
        return p, problems
    if p.port not in (None, 443):
        problems.append(f"non-443 port forbidden: {p.port}")
    try:
        ipaddress.ip_address(p.hostname)
    except ValueError:
        pass
    else:
        problems.append("IP literal hostname forbidden")
    if p.hostname not in allowed:
        problems.append(f"host not allowlisted: {p.hostname}")
    return p, problems


def resolve_and_check(host: str):
    """Resolve and reject non-public addresses. Note: TOCTOU/DNS-rebinding is a
    known limitation of this harness; the product downloader must pin/verify the
    connected peer address."""
    try:
        infos = socket.getaddrinfo(host, 443, type=socket.SOCK_STREAM)
    except socket.gaierror as e:
        return [f"DNS resolution failed: {e}"]
    problems = []
    for info in infos:
        addr = info[4][0]
        try:
            ip = ipaddress.ip_address(addr)
        except ValueError:
            problems.append(f"unparseable resolved address: {addr}")
            continue
        if not _ip_is_public(ip):
            problems.append(f"resolved to non-public address: {addr}")
    if not infos:
        problems.append("no addresses resolved")
    return problems


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _open(url, timeout, use_proxy=False):
    handlers = [_NoRedirect]
    if not use_proxy:
        handlers.append(urllib.request.ProxyHandler({}))
    opener = urllib.request.build_opener(*handlers)
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    return opener.open(req, timeout=timeout)


def download_verify(url, expected, out_path, max_bytes, timeout, allowed_hosts,
                    use_proxy=False):
    """Return a JSON-serialisable result dict. Raises on policy/verification errors."""
    result = {
        "url": url,
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "urlChain": [],
        "expected": {},
        "observed": {},
        "ok": False,
    }
    for algo in ("sha256", "sha1", "md5"):
        if expected.get(algo):
            result["expected"][algo] = expected[algo].lower()
    if expected.get("size") is not None:
        result["expected"]["size"] = int(expected["size"])

    current = url
    parsed, problems = validate_url(current, allowed_hosts)
    if problems:
        raise ValueError("URL rejected: " + "; ".join(problems))
    problems = resolve_and_check(parsed.hostname)
    if problems:
        raise ValueError("DNS rejected: " + "; ".join(problems))

    out_path = os.path.abspath(out_path)
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    fd, tmp_path = tempfile.mkstemp(prefix=".partial-", dir=os.path.dirname(out_path))
    digests = {a: hashlib.new(a) for a in ("sha256", "sha1", "md5")}
    size = 0
    started = time.time()
    try:
        for hop in range(MAX_REDIRECTS + 1):
            result["urlChain"].append(current)
            try:
                resp = _open(current, timeout, use_proxy=use_proxy)
            except urllib.error.HTTPError as e:
                if 300 <= e.code < 400:
                    loc = e.headers.get("Location")
                    if not loc:
                        raise ValueError(f"redirect {e.code} without Location")
                    if hop >= MAX_REDIRECTS:
                        raise ValueError("too many redirects")
                    nxt = urllib.parse.urljoin(current, loc)
                    np, nproblems = validate_url(nxt, allowed_hosts)
                    if nproblems:
                        raise ValueError(f"redirect rejected: {nproblems}")
                    if np.scheme != "https":
                        raise ValueError("redirect downgrade to non-https")
                    if not _ip_is_public_all(np.hostname):
                        raise ValueError("redirect to non-public host")
                    current = nxt
                    continue
                raise ValueError(f"HTTP {e.code}: {e.reason}")
            with resp:
                if resp.status != 200:
                    raise ValueError(f"unexpected HTTP status {resp.status}")
                declared = resp.headers.get("Content-Length")
                if declared is not None:
                    try:
                        declared = int(declared)
                    except ValueError:
                        raise ValueError("invalid Content-Length")
                    if declared > max_bytes:
                        raise ValueError(
                            f"Content-Length {declared} exceeds max {max_bytes}")
                    if expected.get("size") is not None and declared != int(expected["size"]):
                        raise ValueError(
                            f"Content-Length {declared} != expected size {expected['size']}")
                while True:
                    chunk = resp.read(CHUNK)
                    if not chunk:
                        break
                    size += len(chunk)
                    if size > max_bytes:
                        raise ValueError(f"download exceeds max_bytes {max_bytes}")
                    if expected.get("size") is not None and size > int(expected["size"]):
                        raise ValueError("download exceeds expected size")
                    os.write(fd, chunk)
                    for d in digests.values():
                        d.update(chunk)
            break
        else:
            raise ValueError("too many redirects")

        observed = {a: d.hexdigest() for a, d in digests.items()}
        observed["size"] = size
        result["observed"] = observed
        mismatches = []
        if expected.get("size") is not None and size != int(expected["size"]):
            mismatches.append(f"size {size} != {expected['size']}")
        for algo in ("sha256", "sha1", "md5"):
            want = expected.get(algo)
            if want and observed[algo] != want.lower():
                mismatches.append(f"{algo} {observed[algo]} != {want.lower()}")
        if mismatches:
            result["error"] = "verification failed: " + "; ".join(mismatches)
            raise ValueError(result["error"])

        os.fsync(fd)
        os.close(fd)
        fd = -1
        os.replace(tmp_path, out_path)
        result["ok"] = True
        result["out"] = out_path
        result["elapsedSeconds"] = round(time.time() - started, 3)
        return result
    finally:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _ip_is_public_all(host: str) -> bool:
    return not resolve_and_check(host)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--url", required=True)
    ap.add_argument("--sha256")
    ap.add_argument("--sha1")
    ap.add_argument("--md5")
    ap.add_argument("--size", type=int)
    ap.add_argument("--out", help="destination path (required unless --check-only)")
    ap.add_argument("--max-bytes", type=int, default=256 * 1024 * 1024)
    ap.add_argument("--timeout", type=float, default=60.0)
    ap.add_argument("--allow-host", action="append", default=[])
    ap.add_argument("--check-only", action="store_true",
                    help="only validate the URL/policy, no network")
    ap.add_argument("--use-proxy", action="store_true")
    args = ap.parse_args(argv)

    allowed = set(DEFAULT_ALLOWED_HOSTS) | set(args.allow_host)
    if args.check_only:
        p, problems = validate_url(args.url, allowed)
        print(json.dumps({"url": args.url, "host": p.hostname if p else None,
                          "problems": problems}, indent=2))
        return 0 if not problems else 2
    if not args.out:
        ap.error("--out is required unless --check-only is used")

    expected = {"sha256": args.sha256, "sha1": args.sha1,
                "md5": args.md5, "size": args.size}
    try:
        result = download_verify(args.url, expected, args.out, args.max_bytes,
                                 args.timeout, allowed, args.use_proxy)
    except Exception as e:  # policy/HTTP/hash failures all become actionable JSON
        print(json.dumps({"ok": False, "error": str(e)}, indent=2), file=sys.stderr)
        return 2
    print(json.dumps(result, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
