/**
 * Builds a version that installed copies can update to: its signed installer, and `latest.json`,
 * the file they look for at `QUART_UPDATE_URL`. How to use it: README, "Publish an update".
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const ROOT = join(import.meta.dirname, '..')

/** What installed copies read at `feed`. The installer lies beside it. */
export function latestJson(version: string, installer: string, signature: string, feed: string): string {
  const url = new URL(installer, feed).href
  return `${JSON.stringify({ version, platforms: { 'windows-x86_64': { url, signature } } }, null, 2)}\n`
}

/** The number of the key, from a public key or a signature as Tauri writes them. */
export function keyNumber(minisign: string): string {
  const [, body = ''] = Buffer.from(minisign, 'base64').toString('utf8').split('\n')
  return Buffer.from(body, 'base64').subarray(2, 10).toString('hex')
}

function fail(why: string): never {
  console.error(why)
  process.exit(1)
}

function setting(name: string): string {
  return process.env[name]?.trim() || fail(`Set ${name} first: see "Publish an update" in the README.`)
}

function main(): void {
  setting('QUART_API_URL')
  setting('TAURI_SIGNING_PRIVATE_KEY')
  const feed = setting('QUART_UPDATE_URL')
  const pubkey = setting('QUART_UPDATE_PUBKEY')

  const config = JSON.stringify({ bundle: { createUpdaterArtifacts: true }, plugins: { updater: { pubkey } } })
  const tauri = createRequire(import.meta.url).resolve('@tauri-apps/cli/tauri.js')
  const built = spawnSync(process.execPath, [tauri, 'build', '--config', config], { cwd: ROOT, stdio: 'inherit' })
  if (built.status !== 0) process.exit(built.status ?? 1)

  const app = JSON.parse(readFileSync(join(ROOT, 'app/tauri.conf.json'), 'utf8')) as { productName: string; version: string }
  const folder = join(process.env['CARGO_TARGET_DIR'] ?? join(ROOT, 'target'), 'release/bundle/nsis')
  const installer = `${app.productName}_${app.version}_x64-setup.exe`
  const signature = readFileSync(join(folder, `${installer}.sig`), 'utf8').trim()
  // Tauri only warns.
  if (keyNumber(signature) !== keyNumber(pubkey)) {
    fail('QUART_UPDATE_PUBKEY is not the public half of the key that signed: installed copies would refuse this update.')
  }
  writeFileSync(join(folder, 'latest.json'), latestJson(app.version, installer, signature, feed))
  console.log(`\nIn ${folder}. Put them online in this order:\n1. ${installer}, at ${new URL(installer, feed).href}\n2. latest.json, at ${feed}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()
