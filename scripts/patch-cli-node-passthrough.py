#!/usr/bin/env python3
"""Stop cli-node from rewriting caller-owned request fields (thinking, tool_choice).

The kin wrapper inside cli-node hands the caller's body to applyNativeModelPolicy
(src/kin/nativePolicy.ts), which rewrites it before the request leaves the slot:

  claude-opus-5-5 / claude-sonnet-5-5  thinking disabled|enabled|budget_tokens -> {"type":"adaptive"}
  claude-opus-5-5                     tool_choice any|tool|required -> {"type":"auto"}
  haiku older than 5.5                thinking -> {"type":"disabled"}

So an `enabled`/`disabled` request that Anthropic would reject with 400 is sent
as `adaptive` and comes back 200. kin-kernel is not involved: it forwards the body
unchanged.

Verified with scripts/verify-cli-node-passthrough.mjs (8/8 cases per mode):
  stock           disabled/enabled -> adaptive; tool_choice any|tool -> auto
  --mode thinking disabled/enabled reach the wire unchanged; tool_choice still auto
  --mode all      thinking and tool_choice both reach the wire unchanged
Mode `all` also stops the haiku/legacy normalization, so use `thinking` unless the
whole policy should be off.

Usage (Linux x86-64, the artifact's own platform):
  python3 scripts/patch-cli-node-passthrough.py --input cli-node --mode thinking --output cli-node.patched
  python3 scripts/patch-cli-node-passthrough.py --input cli-node --mode all      --output cli-node.patched
  python3 scripts/patch-cli-node-passthrough.py --input cli-node --mode thinking --check

Modes:
  thinking  only the thinking rewrite is removed; tool_choice and haiku rules stay
  all       applyNativeModelPolicy returns immediately: every field passes through as sent

The artifact ships UPX-packed, so the script unpacks it, applies a same-length
byte replacement (no offsets move) and packs the result again with
`upx --best --lzma`. `upx` is found via --upx, else on PATH.

Exit codes: 0 ok, 1 already patched, 2 usage / pin mismatch, 3 anchor problem.
"""
import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile

UPX_BANNER = b"$Info: This file is packed with the UPX executable packer"

# --- mode: thinking -------------------------------------------------------
THINK_OLD = (
    b'  if (thinking) {\n'
    b'    const type = "type" in thinking ? String(thinking.type || "").toLowerCase() : "";\n'
    b'    const legacy = "budget_tokens" in thinking && thinking.budget_tokens != null;\n'
    b'    if (type === "disabled" || type === "enabled" || legacy)\n'
    b'      body.thinking = adaptiveThinking(thinking);'
)
THINK_NEW = THINK_OLD.replace(b"if (thinking) {", b"if (false   ) {", 1)

# --- mode: all ------------------------------------------------------------
ALL_OLD = (
    b'function applyNativeModelPolicy(body) {\n'
    b'  if (!body || typeof body !== "object")\n'
    b'    return;'
)
ALL_NEW = ALL_OLD.replace(b'typeof body !== "object"', b'typeof body === "object"', 1)

assert len(THINK_OLD) == len(THINK_NEW)
assert len(ALL_OLD) == len(ALL_NEW)

MODES = {
    "thinking": (THINK_OLD, THINK_NEW),
    "all": (ALL_OLD, ALL_NEW),
}


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def find_upx(explicit):
    if explicit:
        return explicit if os.path.isfile(explicit) else None
    return shutil.which("upx")


def run(argv):
    proc = subprocess.run(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    if proc.returncode != 0:
        sys.stdout.write(proc.stdout)
        raise RuntimeError("command failed: %s" % " ".join(argv))
    return proc.stdout


def main():
    ap = argparse.ArgumentParser(description="Stop cli-node from rewriting caller-owned request fields.")
    ap.add_argument("--input", required=True, help="stock cli-node (packed or unpacked)")
    ap.add_argument("--output", help="where to write the patched artifact")
    ap.add_argument("--mode", required=True, choices=sorted(MODES))
    ap.add_argument("--check", action="store_true", help="only report whether the patch applies")
    ap.add_argument("--upx", help="path to the upx binary (default: PATH)")
    ap.add_argument("--no-repack", action="store_true", help="leave the output unpacked (~107 MB)")
    ap.add_argument("--expect-sha256", help="refuse to patch an input with another sha256")
    args = ap.parse_args()

    if not os.path.isfile(args.input):
        print("input not found: %s" % args.input)
        return 2
    before = sha256(args.input)
    if args.expect_sha256 and before != args.expect_sha256:
        print("sha256 mismatch: got %s want %s" % (before, args.expect_sha256))
        return 2

    with open(args.input, "rb") as f:
        raw = f.read()
    packed = UPX_BANNER in raw
    upx = find_upx(args.upx) if packed else None
    if packed and not upx:
        print("input is UPX-packed and no upx binary was found; pass --upx /path/to/upx")
        return 2

    old, new = MODES[args.mode]
    out_dir = os.path.dirname(os.path.abspath(args.output or args.input))
    offset = changed = 0
    patched = b""

    work = tempfile.mkdtemp(prefix="cli-node-patch-")
    try:
        data = raw
        if packed:
            plain = os.path.join(work, "unpacked")
            run([upx, "-d", "-o", plain, args.input])
            with open(plain, "rb") as f:
                data = f.read()

        if new in data:
            print("already patched (mode %s)" % args.mode)
            return 1
        # The two patches sit at different anchors, so `all` can layer on `thinking`.
        if args.mode == "thinking" and ALL_NEW in data:
            print("already patched with mode all, which covers mode thinking; nothing to do")
            return 1
        stacked = args.mode == "all" and THINK_NEW in data

        count = data.count(old)
        if count != 1:
            print("anchor for mode %s found %d times, expected 1; cli-node changed, re-locate the code" % (args.mode, count))
            return 3
        offset = data.find(old)
        if args.check:
            print("patchable (mode %s) at offset %d of the %s binary (sha256 %s)"
                  % (args.mode, offset, "unpacked" if packed else "input", before))
            return 0
        if not args.output:
            print("--output is required unless --check")
            return 2
        if not os.path.isdir(out_dir):
            print("output directory does not exist: %s" % out_dir)
            return 2

        patched = data[:offset] + new + data[offset + len(old):]
        assert len(patched) == len(data)
        changed = sum(1 for a, b in zip(data, patched) if a != b)

        if packed and not args.no_repack:
            staged = os.path.join(work, "staged")
            with open(staged, "wb") as f:
                f.write(patched)
            os.chmod(staged, 0o755)
            run([upx, "--best", "--lzma", staged])
            with open(staged, "rb") as f:
                patched = f.read()
        with open(args.output, "wb") as f:
            f.write(patched)
        os.chmod(args.output, 0o755)
    except RuntimeError as error:
        print(str(error))
        return 3
    finally:
        shutil.rmtree(work, ignore_errors=True)

    print("mode      %s%s" % (args.mode, " (layered on an existing thinking patch)" if stacked else ""))
    print("offset    %d (%d bytes changed, same length)" % (offset, changed))
    print("packed    %s" % ("yes" if UPX_BANNER in patched else "no"))
    print("before    %s" % before)
    print("after     %s" % sha256(args.output))
    print("output    %s (%d bytes)" % (args.output, len(patched)))
    return 0


if __name__ == "__main__":
    sys.exit(main())
