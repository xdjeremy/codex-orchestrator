#!/usr/bin/env python3
"""Build a VPS release from the tested Compose definition and published image digests."""

import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import tarfile


ROOT = Path(__file__).resolve().parents[1]
ASSETS = (
    "AGENTS.md",
    "README.md",
    "config/projects.example.json",
    "deploy/Caddyfile.container.example",
    "deploy/Caddyfile.host.example",
    "deploy/compose.callback-proxy.yaml",
    "deploy/postgres-init.sh",
    "deploy/pair-project.html",
    "deploy/project_setup.py",
    "deploy/rakazo.network.yaml",
    "scripts/install-worker-kit.sh",
    "scripts/rakazo-orch",
    "worker-kit/WORKFLOW.md",
    "worker-kit/worker.py",
)
VERSION = re.compile(r"v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)")
DIGEST_IMAGE = re.compile(r"[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}")


def release_compose(api_image, worker_image):
    # Let Compose resolve anchors without interpolating any builder credentials.
    config = subprocess.check_output([
        "docker", "compose", "-f", str(ROOT / "compose.yaml"), "config", "--no-interpolate",
        "--no-normalize", "--no-path-resolution", "--format", "json",
    ])
    spec = {k: v for k, v in json.loads(config).items() if not k.startswith("x-")}
    state_mounts = {"./config/projects.json", "./secrets/api", "./secrets/worker"}
    images = {"api": api_image, "worker": worker_image}
    for service in spec["services"].values():
        if "build" in service:
            service["image"] = images[service.pop("build")["target"]]
        for mount in service.get("volumes", []):
            if mount["type"] == "bind" and mount["source"] in state_mounts:
                mount["source"] = "${RAKAZO_ORCH_STATE:?}/" + mount["source"][2:]
    return (json.dumps(spec, indent=2, sort_keys=True) + "\n").encode()


def build(version, api_image, worker_image, destination):
    contents = {name: (ROOT / name).read_bytes() for name in ASSETS}
    contents["VERSION"] = (version + "\n").encode()
    contents["compose.yaml"] = release_compose(api_image, worker_image)
    destination.mkdir(parents=True, exist_ok=True)
    bundle = destination / f"rakazo-orch-{version}.tar.gz"
    with bundle.open("wb") as raw, gzip.GzipFile(filename="", fileobj=raw, mode="wb", mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            for name, data in sorted(contents.items()):
                member = tarfile.TarInfo(name)
                member.mode = 0o755 if name in ("scripts/rakazo-orch", "scripts/install-worker-kit.sh", "deploy/postgres-init.sh") else 0o644
                member.size = len(data)
                archive.addfile(member, io.BytesIO(data))
    launcher = destination / "rakazo-orch"
    launcher.write_bytes(contents["scripts/rakazo-orch"])
    launcher.chmod(0o755)
    pairing = destination / "pair-project.html"
    pairing.write_bytes(contents["deploy/pair-project.html"])
    lines = [f"{hashlib.sha256(asset.read_bytes()).hexdigest()}  {asset.name}\n" for asset in (launcher, bundle, pairing)]
    (destination / "SHA256SUMS").write_text("".join(lines), encoding="ascii")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("version")
    parser.add_argument("api_image")
    parser.add_argument("worker_image")
    parser.add_argument("output_dir", type=Path)
    args = parser.parse_args()
    if not VERSION.fullmatch(args.version):
        parser.error("expected a stable release tag such as v0.1.0")
    if not all(DIGEST_IMAGE.fullmatch(image) for image in (args.api_image, args.worker_image)):
        parser.error("both image references must include a sha256 digest")
    build(args.version, args.api_image, args.worker_image, args.output_dir)
