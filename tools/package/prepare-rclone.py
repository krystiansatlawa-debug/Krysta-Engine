"""Bundle the pinned official Windows x64 Rclone release, without executing it."""
import argparse
import hashlib
import pathlib
import shutil
import struct
import tempfile
import urllib.request
import zipfile

VERSION = "1.76.1"
ARCHIVE = f"rclone-v{VERSION}-windows-amd64.zip"
PREFIX = f"rclone-v{VERSION}-windows-amd64/"
URL = f"https://github.com/rclone/rclone/releases/download/v{VERSION}/{ARCHIVE}"
SHA256 = "dd427474e0cdb8bf1461c742340c893f153ec7bede92e5c1c80659248ec1dfa8"
SIZE = 31728496
REPO = pathlib.Path(__file__).resolve().parents[2]

def verified(path):
    if not path.is_file() or path.stat().st_size != SIZE:
        return False
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest() == SHA256

def prepare(cache, destination):
    cache.mkdir(parents=True, exist_ok=True)
    archive = cache / ARCHIVE
    if not verified(archive):
        with tempfile.TemporaryDirectory(dir=cache) as tmp:
            partial = pathlib.Path(tmp) / ARCHIVE
            with urllib.request.urlopen(URL, timeout=60) as response, partial.open("xb") as f:
                remaining = SIZE
                while True:
                    data = response.read(1024 * 1024)
                    if not data:
                        break
                    remaining -= len(data)
                    if remaining < 0:
                        raise ValueError("Rclone archive exceeds pinned size")
                    f.write(data)
            if not verified(partial):
                raise ValueError("Rclone archive SHA256/size mismatch")
            partial.replace(archive)
    if not verified(archive):
        raise ValueError("Cached Rclone archive verification failed")
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(archive) as z, tempfile.TemporaryDirectory(dir=destination) as tmp:
        stage = pathlib.Path(tmp)
        # Extract named files only; never unpack archive-controlled paths.
        info = z.getinfo(PREFIX + "rclone.exe")
        if not 1024 < info.file_size < 200 * 1024 * 1024:
            raise ValueError("Unexpected executable size")
        exe = stage / "rclone.exe"
        with z.open(info) as source, exe.open("xb") as out:
            shutil.copyfileobj(source, out)
        with exe.open("rb") as f:
            if f.read(2) != b"MZ":
                raise ValueError("Invalid Windows executable")
            # Verify PE signature and architecture, not just DOS magic.
            f.seek(0x3C)
            pe_offset = struct.unpack("<I", f.read(4))[0]
            if not 64 <= pe_offset <= info.file_size - 6:
                raise ValueError("Invalid PE header offset")
            f.seek(pe_offset)
            if f.read(4) != b"PE\0\0" or struct.unpack("<H", f.read(2))[0] != 0x8664:
                raise ValueError("Rclone is not a Windows AMD64 executable")
        for name in ("README.txt", "README.html", "git-log.txt", "COPYING", "LICENSE"):
            if PREFIX + name in z.namelist():
                entry = z.getinfo(PREFIX + name)
                if entry.file_size > 32 * 1024 * 1024:
                    raise ValueError("Oversized notice")
                with z.open(entry) as source, (stage / name).open("xb") as out:
                    shutil.copyfileobj(source, out)
        shutil.copyfile(REPO / "resources/rclone/COPYING", stage / "LICENSE-rclone.txt")
        (stage / "NOTICE.txt").write_text(
            f"Rclone {VERSION}, official unmodified Windows x64 release.\n"
            f"Source: https://github.com/rclone/rclone/tree/v{VERSION}\n"
            f"Archive: {URL}\nSHA256: {SHA256}\n"
            "Rclone is distributed under the MIT license; see LICENSE-rclone.txt.\n",
            encoding="utf-8")
        for item in stage.iterdir():
            item.replace(destination / item.name)
    print(f"Bundled verified Rclone {VERSION} at {destination}")

if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--destination", type=pathlib.Path, required=True)
    parser.add_argument("--cache", type=pathlib.Path, required=True)
    args = parser.parse_args()
    prepare(args.cache, args.destination)
