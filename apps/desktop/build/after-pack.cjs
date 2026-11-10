// @ts-check
/**
 * electron-builder afterPack hook (electron-builder.yml `afterPack`): the packed app must hold
 * the native binaries Quart needs, or `dist:win` / `dist:mac` fails.
 *
 * Twice a binary went missing from the installer with every test green: sharp's Windows build
 * (no screenshots) and get-windows' Windows binding (no app usage, and no error either). The
 * tests read the development node_modules; this reads what electron-builder actually copied into
 * resources/app.asar.unpacked. On a Windows build machine it also runs the packed
 * `Quart.exe --smoke`, which loads them.
 */
const { execFileSync } = require('node:child_process')
const { copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')

/** electron-builder's Arch enum. */
const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' }
const SMOKE_TIMEOUT_MS = 60_000

/**
 * What must be in app.asar.unpacked/node_modules, as [label, pattern over POSIX paths].
 * @param {string} platform electron platform name: win32 | darwin
 * @param {string} arch x64 | arm64 | universal
 * @returns {Array<[string, RegExp]> | null}
 */
function requiredBinaries(platform, arch) {
  if (platform !== 'win32' && platform !== 'darwin') return null
  const archs = arch === 'universal' ? ['arm64', 'x64'] : [arch]
  /** @type {Array<[string, RegExp]>} */
  const list = [['sharp (JavaScript)', /^sharp\/package\.json$/]]
  if (platform === 'darwin') list.push(['get-windows helper (main)', /^get-windows\/main$/])
  for (const a of archs) {
    if (platform === 'win32') {
      list.push(
        [`@img/sharp-win32-${a} binary`, new RegExp(`^@img/sharp-win32-${a}/lib/sharp-win32-${a}[^/]*\\.node$`)],
        [`@img/sharp-win32-${a} libvips`, new RegExp(`^@img/sharp-win32-${a}/lib/libvips-42\\.dll$`)],
        [`get-windows binding (win32-${a})`, new RegExp(`^get-windows/lib/binding/napi-\\d+-win32-unknown-${a}/node-get-windows\\.node$`)],
        [`uiohook-napi (win32-${a})`, new RegExp(`^uiohook-napi/prebuilds/win32-${a}/[^/]+\\.node$`)],
      )
    } else {
      // macOS: libvips is a package of its own, an optional dependency of the sharp binary's.
      list.push(
        [`@img/sharp-darwin-${a} binary`, new RegExp(`^@img/sharp-darwin-${a}/lib/sharp-darwin-${a}[^/]*\\.node$`)],
        [`@img/sharp-libvips-darwin-${a}`, new RegExp(`^@img/sharp-libvips-darwin-${a}/lib/libvips-cpp[^/]*\\.dylib$`)],
        [`uiohook-napi (darwin-${a})`, new RegExp(`^uiohook-napi/prebuilds/darwin-${a}/[^/]+\\.node$`)],
      )
    }
  }
  return list
}

/**
 * The labels of the binaries missing from a listing of app.asar.unpacked/node_modules.
 * Pure, so it is unit-tested (test/after-pack.test.ts).
 * @param {readonly string[]} paths relative POSIX paths of every file under node_modules
 * @param {string} platform
 * @param {string} arch
 * @returns {string[]}
 */
function missingNativeBinaries(paths, platform, arch) {
  const required = requiredBinaries(platform, arch)
  if (!required) return [`no native-binary list for ${platform}-${arch}`]
  return required.filter(([, pattern]) => !paths.some((p) => pattern.test(p))).map(([label]) => label)
}

/** Every file under `dir`, as POSIX paths relative to it. */
function listFiles(dir, prefix = '') {
  /** @type {string[]} */
  const out = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) out.push(...listFiles(join(dir, entry.name), rel))
    else out.push(rel)
  }
  return out
}

/** Sleeps without an event loop (the hook is synchronous here). */
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)

/**
 * Deletes a file, retrying for a while: Electron's helper processes (GPU, crash handler) run
 * from the same exe and can outlive the smoke run by a moment, and an antivirus may scan a
 * program that just ran. Throws if it is still there, so the copy can never ship.
 */
function removeWithRetries(file, timeoutMs = 60_000) {
  const until = Date.now() + timeoutMs
  for (;;) {
    try {
      rmSync(file, { force: true })
      if (!existsSync(file)) return
    } catch (err) {
      if (Date.now() > until) throw new Error(`Could not delete ${file} after the smoke run: ${String(err)}`)
    }
    if (Date.now() > until) throw new Error(`Could not delete ${file} after the smoke run`)
    sleep(500)
  }
}

/**
 * Runs `--smoke` from a copy of the packed exe, next to it (so it finds resources\app.asar),
 * with a throwaway profile folder. The packed exe itself is never run: electron-builder edits it
 * right after this hook, and on the walkthrough PC the antivirus blocked writing to an exe that
 * had just run. Throws on a failure.
 */
function runPackedSmoke(exe) {
  const copy = exe.replace(/\.exe$/i, `-smoke-${process.pid}.exe`)
  const profile = mkdtempSync(join(tmpdir(), 'quart-smoke-'))
  copyFileSync(exe, copy)
  try {
    const out = execFileSync(copy, ['--smoke', `--user-data-dir=${profile}`], {
      encoding: 'utf8',
      timeout: SMOKE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (!/native ok/.test(out)) throw new Error(`no "native ok" in its output:\n${out}`)
    return out.trim()
  } catch (err) {
    const e = /** @type {{ stdout?: string, stderr?: string, message: string }} */ (err)
    throw new Error(`The packed app's --smoke failed: ${e.message}\n${e.stdout ?? ''}${e.stderr ?? ''}`)
  } finally {
    removeWithRetries(copy)
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
  }
}

/** @param {any} context electron-builder's AfterPackContext */
async function afterPack(context) {
  const platform = context.electronPlatformName
  const arch = ARCH_NAMES[context.arch] ?? String(context.arch)
  const modules = join(context.packager.getResourcesDir(context.appOutDir), 'app.asar.unpacked', 'node_modules')
  const files = existsSync(modules) ? listFiles(modules) : []
  const missing = missingNativeBinaries(files, platform, arch)
  if (missing.length > 0) {
    throw new Error(
      `The packed app is missing native binaries (${platform}-${arch}), in ${modules}:\n` +
        missing.map((m) => `  - ${m}`).join('\n') +
        '\nRun pnpm install (pnpm must be allowed to run get-windows\' install script), and check asarUnpack.',
    )
  }
  console.log(`  • afterPack: native binaries present (${platform}-${arch})`)
  if (platform === 'win32' && process.platform === 'win32' && arch === process.arch) {
    const exe = join(context.appOutDir, `${context.packager.appInfo.productFilename}.exe`)
    console.log(`  • afterPack: ${runPackedSmoke(exe)}`)
  }
}

module.exports = afterPack
module.exports.default = afterPack
module.exports.missingNativeBinaries = missingNativeBinaries
