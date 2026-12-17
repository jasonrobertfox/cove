"""Refresh bundled Rust dependency notices after fetching release targets."""
import os
from pathlib import Path
import subprocess
import tomllib

targets = ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc",
           "x86_64-apple-darwin", "aarch64-apple-darwin",
           "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu",
           "x86_64-pc-windows-gnullvm"]
home = Path(os.environ.get("CARGO_HOME", Path.home() / ".cargo"))
packages = set()
for target in targets:
    output = subprocess.check_output(["cargo", "tree", "--locked", "--offline",
                                      "--target", target, "--prefix", "none",
                                      "--format", "{p}"], encoding="utf-8")
    for line in output.splitlines():
        name, version = line.split()[:2]
        if name != "cove":
            packages.add((name, version[1:]))

texts = {}
rows = []
for name, version in sorted(packages):
    crate = name + "-" + version
    root = next((home / "registry/src").glob("*/" + crate))
    meta = tomllib.loads((root / "Cargo.toml").read_text(encoding="utf-8"))["package"]
    docs = [p for p in root.iterdir() if p.is_file() and
            p.name.lower().startswith(("license", "licence", "copying", "notice", "copyright"))]
    license_id = meta.get("license") or meta["license-file"]
    if not docs:
        if "Apache-2.0" in license_id:
            docs = [
                next((home / "registry/src").glob("*/serde-[0-9]*/LICENSE-APACHE"))]
        elif meta["repository"] == "https://github.com/madsmtm/objc2":
            docs = [Path("scripts/objc2-MIT.txt")]
        else:
            raise ValueError("Manual license check required for " + crate)
    numbers = []
    for p in sorted(docs):
        text = p.read_text(encoding="utf-8-sig").strip()
        text = "\n".join(s.rstrip() for s in text.splitlines())
        if text:
            numbers.append(str(texts.setdefault(text, len(texts) + 1)))
    rows.append(f"{name} {version}  {license_id}  [{', '.join(numbers)}]\n"
                f"https://crates.io/crates/{name}/{version}")
header = """Third-party notices for Cove desktop

These terms apply to their respective dependencies only. Includes build tools
and dependencies specific to individual platforms. The crate URLs provide
the original source packages corresponding to Cargo.lock, including any
MPL-covered files. Cove uses those packages unmodified.

SQLite is in the public domain. See https://sqlite.org/copyright.html
Rust standard library and toolchain notices are available at
https://github.com/rust-lang/rust/tree/1.100.1/LICENSES

"""
Path("THIRD-PARTY-RUST.txt").write_text(header + "\n\n".join(rows) + "\n" +
    "".join(f"\n\n===== [{n}] =====\n\n{text}\n" for text, n in texts.items()),
    encoding="utf-8", newline="\n")
print(f"{len(packages)} crates, {len(texts)} license texts")
