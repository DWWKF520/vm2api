#!/usr/bin/env node
/**
 * Slot payloads (closed-source kernels, wrap CLIs, glibc shim) live in a GitHub
 * release, not in git. deploy/payload.json pins every file by size and sha256.
 *
 *   node scripts/fetch-payload.mjs [--dest DIR]   download missing / stale files
 *   node scripts/fetch-payload.mjs --check        verify local files, no network
 *   node scripts/fetch-payload.mjs --stage DIR    copy local files out under their
 *                                                 asset names, for `gh release upload`
 *   node scripts/fetch-payload.mjs --pin TAG      re-hash local files into the
 *                                                 manifest and point it at release TAG
 *
 * VM2API_PAYLOAD_BASE_URL overrides https://github.com/<repo>/releases/download.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

const root = path.resolve(import.meta.dirname, '..')
const { values: opts } = parseArgs({
  options: {
    dest: { type: 'string', default: root },
    manifest: { type: 'string', default: path.join(root, 'deploy', 'payload.json') },
    check: { type: 'boolean', default: false },
    stage: { type: 'string' },
    pin: { type: 'string' },
  },
})

const manifest = JSON.parse(fs.readFileSync(opts.manifest, 'utf8'))
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex')

// Local replacements for pinned assets, so a patched build ships with the payload
// instead of being overwritten by the stock one on every fetch.
//
//   VM2API_LOCAL_ASSETS="cli-node=/srv/build/cli-node,kin-kernel=/srv/build/kk"
//
// or simply drop files named after the asset into deploy/local/ (gitignored).
// An overridden asset is used as-is and skips the manifest hash comparison.
const LOCAL_DIR = path.join(root, 'deploy', 'local')
const localAssets = new Map()
for (const pair of String(process.env.VM2API_LOCAL_ASSETS || '').split(',')) {
  const i = pair.indexOf('=')
  if (i > 0) localAssets.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim())
}
for (const file of manifest.files) {
  if (localAssets.has(file.asset)) continue
  const candidate = path.join(LOCAL_DIR, file.asset)
  if (fs.existsSync(candidate)) localAssets.set(file.asset, candidate)
}

function localOverride(file) {
  const source = localAssets.get(file.asset)
  if (!source) return null
  try {
    return fs.readFileSync(source)
  } catch (error) {
    throw new Error(`local asset ${file.asset} (${source}): ${error.message}`)
  }
}

function readLocal(file) {
  try {
    return fs.readFileSync(path.join(opts.dest, file.path))
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

function matches(buf, file) {
  return buf !== null && buf.length === file.size && sha256(buf) === file.sha256
}

if (opts.pin) {
  // Pinning a local override would publish a patched build as the stock asset.
  const overridden = manifest.files.filter((file) => localOverride(file)).map((file) => file.asset)
  if (overridden.length) {
    console.error(`refusing to pin: ${overridden.join(', ')} come from local overrides, not the pinned release`)
    process.exit(2)
  }
  for (const file of manifest.files) {
    const buf = readLocal(file)
    if (buf === null) throw new Error(`${file.path} is missing; cannot pin`)
    file.size = buf.length
    file.sha256 = sha256(buf)
  }
  manifest.release = opts.pin
  fs.writeFileSync(opts.manifest, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log(`pinned ${manifest.files.length} files to ${opts.pin}`)
} else if (opts.stage) {
  fs.mkdirSync(opts.stage, { recursive: true })
  const staged = new Map()
  for (const file of manifest.files) {
    const buf = localOverride(file) ?? readLocal(file)
    if (!buf) throw new Error(`${file.path} is missing`)
    if (localOverride(file)) {
      console.error(`warning: staging local ${file.asset} (sha256 ${sha256(buf)}), not the pinned build`)
    } else if (!matches(buf, file)) {
      throw new Error(`${file.path} does not match the manifest; run --pin first`)
    }
    // One asset may back several paths (bin/kin-kernel = share/wrap-cli/kin-kernel.bin).
    if (staged.has(file.asset)) {
      if (staged.get(file.asset) !== file.sha256) throw new Error(`asset ${file.asset} maps to different files`)
      continue
    }
    fs.writeFileSync(path.join(opts.stage, file.asset), buf, { mode: 0o755 })
    staged.set(file.asset, file.sha256)
  }
  console.log(`staged ${staged.size} assets in ${opts.stage}`)
} else if (opts.check) {
  const overridden = manifest.files.filter((file) => localOverride(file))
  const bad = manifest.files
    .filter((file) => !localOverride(file))
    .filter((file) => !matches(readLocal(file), file))
    .map((file) => file.path)
  for (const file of overridden) {
    const onDisk = readLocal(file)
    const source = localOverride(file)
    const state = onDisk && sha256(onDisk) === sha256(source) ? 'applied' : 'NOT applied'
    console.log(`local ${file.asset}: ${state} (${sha256(source).slice(0, 12)}…)`)
  }
  if (bad.length) {
    console.error(`payload mismatch (${manifest.release}): ${bad.join(', ')}`)
    process.exit(1)
  }
  console.log(`payload ok (${manifest.release}, ${manifest.files.length} files)`)
} else {
  const base = (process.env.VM2API_PAYLOAD_BASE_URL || `https://github.com/${manifest.repo}/releases/download`).replace(
    /\/+$/,
    '',
  )
  const downloads = new Map()
  for (const file of manifest.files) {
    const target = path.join(opts.dest, file.path)
    const override = localOverride(file)
    if (override) {
      const onDisk = readLocal(file)
      if (onDisk && sha256(onDisk) === sha256(override)) continue
      fs.mkdirSync(path.dirname(target), { recursive: true })
      const tmp = `${target}.local`
      fs.writeFileSync(tmp, override, { mode: 0o755 })
      fs.renameSync(tmp, target)
      console.log(`local ${file.asset} -> ${file.path} (sha256 ${sha256(override)}, not the pinned build)`)
      continue
    }
    if (matches(readLocal(file), file)) continue
    const isCrag = file.path.startsWith('share/crag/') || file.path === 'dist/crag-v2-licensed-amd64.tar.gz'
    const release = isCrag ? manifest.crag_release || manifest.release : manifest.release
    const url = `${base}/${release}/${file.asset}`
    if (!downloads.has(url)) {
      let res
      for (let attempt = 1; attempt <= 4; attempt++) {
        res = await fetch(url).catch((err) => ({ ok: false, status: 0, error: err }))
        if (res.ok) break
        if (attempt < 4) {
          await new Promise((r) => setTimeout(r, attempt * 2000))
        }
      }
      if (!res.ok) throw new Error(`GET ${url} -> HTTP ${res.status}`)
      downloads.set(url, Buffer.from(await res.arrayBuffer()))
    }
    const buf = downloads.get(url)
    if (!matches(buf, file)) {
      throw new Error(`${url} does not match ${file.path} (size ${buf.length}, sha256 ${sha256(buf)})`)
    }
    fs.mkdirSync(path.dirname(target), { recursive: true })
    const tmp = `${target}.download`
    fs.writeFileSync(tmp, buf, { mode: 0o755 })
    fs.renameSync(tmp, target)
    console.log(`fetched ${file.path}`)
  }
  console.log(`payload ready (${manifest.release}, ${manifest.files.length} files)`)
}
