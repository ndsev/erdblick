#!/usr/bin/env python3
"""Reproduce the reviewed npm tooling archives from verified registry inputs."""

import gzip
import hashlib
import io
from pathlib import Path
import subprocess
import tarfile
import tempfile
from urllib.request import urlopen


PACKAGES = {
    "pacote": ("21.5.1", "d671739e5e4b8d1f1042fe3f337c0b471b01a9abd7bb9afb764305d919118612"),
}


def repack(name: str, version: str, expected_digest: str) -> None:
    """Verify, patch and deterministically package one upstream release."""
    destination = Path(__file__).resolve().parent
    url = f"https://registry.npmjs.org/{name}/-/{name}-{version}.tgz"
    with urlopen(url, timeout=60) as response:
        source = response.read()
    if hashlib.sha256(source).hexdigest() != expected_digest:
        raise ValueError(f"Upstream archive digest mismatch: {name}@{version}")
    with tempfile.TemporaryDirectory(prefix=f"erdblick-{name}-") as temporary:
        with tarfile.open(fileobj=io.BytesIO(source)) as archive:
            archive.extractall(temporary, filter="data")
        package = Path(temporary) / "package"
        subprocess.run(
            ["patch", "--batch", "--forward", "-p1", "-i", str(destination / f"{name}-tar8.patch")],
            cwd=package,
            check=True,
        )
        output = destination / f"{name}-{version}-erdblick-tar8.tgz"
        with output.open("wb") as raw, gzip.GzipFile(filename="", mode="wb", fileobj=raw, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w", format=tarfile.PAX_FORMAT) as archive:
                for path in sorted(package.rglob("*")):
                    info = archive.gettarinfo(str(path), arcname="package/" + path.relative_to(package).as_posix())
                    info.uid = info.gid = info.mtime = 0
                    info.uname = info.gname = ""
                    if path.is_file():
                        with path.open("rb") as content:
                            archive.addfile(info, content)
                    else:
                        archive.addfile(info)
        print(hashlib.sha256(output.read_bytes()).hexdigest(), output.name)


if __name__ == "__main__":
    for package_name, (package_version, source_digest) in PACKAGES.items():
        repack(package_name, package_version, source_digest)
