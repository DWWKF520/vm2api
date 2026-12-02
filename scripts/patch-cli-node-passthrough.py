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

Verified with scripts/verify-cli-node-passthrough.mjs and
scripts/verify-cli-node-defaults.mjs:
  stock           disabled/enabled -> adaptive; tool_choice any|tool -> auto;
                  haiku<5.5 with omitted thinking -> {"type":"disabled"}
  thinking        disabled/enabled reach the wire unchanged; tool_choice still auto
  focus55         same as thinking, and scoped to the opus/sonnet 5.5 branch only
  all             thinking and tool_choice both reach the wire unchanged, but the
                  haiku<5.5 default is lost: an omitted thinking becomes adaptive
                  and that model rejects it with 400

Modes:
  thinking  the opus/sonnet 5.5 thinking rewrite is removed; tool_choice and every
            haiku rule stay (same single anchor as before)
  focus55   alias of `thinking`, kept as the explicit name for the narrow fix
  all       applyNativeModelPolicy returns immediately: every field passes through,
            including the haiku<5.5 default that protects those models

Usage (Linux x86-64, the artifact's own platform):
  python3 scripts/patch-cli-node-passthrough.py --input cli-node --mode thinking --output cli-node.patched
  python3 scripts/patch-cli-node-passthrough.py --input cli-node --mode all      --output cli-node.patched
  python3 scripts/patch-cli-node-passthrough.py --input cli-node --mode thinking --check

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

# --- mode: tool_choice ----------------------------------------------------
# The tail of applyNativeModelPolicy forces any|tool|required to "auto" and
# stamps strict:true on the named tool. Returning before the normalization keeps
# the caller's choice; the opus computer-tool migration above it still runs.
CHOICE_OLD = (
    b'  const choice = body.tool_choice;\n'
    b'  const choiceType = typeof choice === "string" ? choice.toLowerCase() : choice && typeof choice === "object" && ("type" in choice) ? String(choice.type || "").toLowerCase() : "";\n'
    b'  if (choiceType !== "any" && choiceType !== "tool" && choiceType !== "required")\n'
    b'    return;'
)
_CHOICE_COND = b'if (choiceType !== "any" && choiceType !== "tool" && choiceType !== "required")'
# Same length: pad inside the parentheses so no offset moves.
_CHOICE_COND_OFF = b"if (false" + b" " * (len(_CHOICE_COND) - len(b"if (false)")) + b")"
assert len(_CHOICE_COND) == len(_CHOICE_COND_OFF), (len(_CHOICE_COND), len(_CHOICE_COND_OFF))
CHOICE_NEW = CHOICE_OLD.replace(_CHOICE_COND, _CHOICE_COND_OFF, 1)

# The other rewrite site: the caller's tool_choice is replaced when thinking is
# on, or when the model rejects disabled thinking. Neutralize the whole gate.
GATE_COND = (
    b'!options2.wireBody && options2.toolChoice?.type === "tool" && (thinking?.type === "enabled"'
    b' || thinking?.type === "adaptive" || thinking === undefined && modelRejectsDisabledThinking(options2.model))'
)
assert len(GATE_COND) == 199, len(GATE_COND)
GATE_NEW = b"false" + b" " * (len(GATE_COND) - len(b"false"))

assert len(THINK_OLD) == len(THINK_NEW)
assert len(ALL_OLD) == len(ALL_NEW)
assert len(CHOICE_OLD) == len(CHOICE_NEW)

# "all" also removes the Haiku<5.5 `disabled` default, so a body that omits
# thinking reaches this late branch and gets an explicit adaptive config. Models
# like Haiku 4.5 reject that. Neutralize the branch so an omitted thinking stays
# omitted and the upstream default applies.
NODEFAULT_OLD = (
    b'if (options2.wireBody && !Object.hasOwn(options2.wireBody, "thinking")'
    b' && !Object.hasOwn(options2.wireBody, "thread") && thinkingConfig.type === "adaptive")'
)
NODEFAULT_NEW = b"if (false" + b" " * (len(NODEFAULT_OLD) - len(b"if (false)")) + b")"
assert len(NODEFAULT_OLD) == len(NODEFAULT_NEW)

# Each mode is a list of (old, new) byte swaps applied in order. Every swap is
# same-length so no offset moves.
MODES = {
    # opus/sonnet 5.5 thinking only; tool_choice and the haiku rules stay.
    "thinking": [(THINK_OLD, THINK_NEW)],
    # same as thinking, under the name used when the scope matters.
    "focus55": [(THINK_OLD, THINK_NEW)],
    # thinking + tool_choice, but the haiku<5.5 disabled default still applies
    # (reviewer-facing name: the caller's fields pass through, model safety nets
    # remain).
    "fields": [(THINK_OLD, THINK_NEW), (CHOICE_OLD, CHOICE_NEW), (GATE_COND, GATE_NEW)],
    # everything: applyNativeModelPolicy returns immediately, which also drops
    # the haiku<5.5 default and makes omitted thinking become adaptive there.
    "all": [(ALL_OLD, ALL_NEW)],
    # layered on `all`: stop the late "omitted thinking -> adaptive" injection so
    # models without adaptive support keep the upstream default.
    "nodefault": [(ALL_OLD, ALL_NEW), (NODEFAULT_OLD, NODEFAULT_NEW)],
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

    swaps = MODES[args.mode]
    out_dir = os.path.dirname(os.path.abspath(args.output or args.input))

    work = tempfile.mkdtemp(prefix="cli-node-patch-")
    try:
        data = raw
        if packed:
            plain = os.path.join(work, "unpacked")
            run([upx, "-d", "-o", plain, args.input])
            with open(plain, "rb") as f:
                data = f.read()

        # `all` already neutralizes the other two anchors; `nodefault` is the one
        # mode designed to be layered on top of an existing `all`.
        if args.mode == "nodefault" and ALL_NEW in data and ALL_OLD not in data:
            swaps = [(NODEFAULT_OLD, NODEFAULT_NEW)]
        if args.mode not in ("all", "nodefault") and ALL_NEW in data:
            print("already patched with mode all, which covers mode %s; nothing to do" % args.mode)
            return 1
        if all(new in data for old, new in swaps):
            print("already patched (mode %s)" % args.mode)
            return 1
        stacked = args.mode in ("all", "nodefault") and THINK_NEW in data

        offsets = []
        for old, new in swaps:
            count = data.count(old)
            if count != 1:
                print("anchor for mode %s found %d times, expected 1; cli-node changed, re-locate the code"
                      % (args.mode, count))
                return 3
            offsets.append(data.find(old))
        if args.check:
            print("patchable (mode %s) at offset(s) %s of the %s binary (sha256 %s)"
                  % (args.mode, ", ".join(str(o) for o in offsets),
                     "unpacked" if packed else "input", before))
            return 0
        if not args.output:
            print("--output is required unless --check")
            return 2
        if not os.path.isdir(out_dir):
            print("output directory does not exist: %s" % out_dir)
            return 2

        patched = data
        for old, new in swaps:
            at = patched.find(old)
            patched = patched[:at] + new + patched[at + len(old):]
            assert len(patched) == len(data)
        offset = offsets[0]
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
