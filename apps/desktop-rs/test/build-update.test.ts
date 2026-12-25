import { describe, expect, it } from 'vitest'
import { keyNumber, latestJson } from '../scripts/build-update'

/** Made with `tauri signer`, with keys thrown away since; the first two belong together. */
const PUBLIC_KEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDQ5MkU4NTMwOEE1MzQxQjQKUldTMFFWT0tNSVV1U1ZEUEFNOGpUSDE5NGxTN09kWjlpTlJjaDJOSVN0SzZOMjcxQlhId1FEcjYK'
const SIGNATURE =
  'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVTMFFWT0tNSVV1U1Z6c29PNDhZWEdHYVBCY2FodUsvTk11RzNZbi9JcUs1NEJzdHZOKzJIaE15L2pHaVZLUmN5VTBKaHdHK3VWTXdxTW1Lckl6U3JmWE5rTmZlamRFdGdVPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk4MjE4OTUzCWZpbGU6UXVhcnRfOS45LjlfeDY0LXNldHVwLmV4ZQl2ZXJzaW9uOjkuOS45CkNmQllFWmNXS3VVa2FvQUVxb3VFN0cwVlN6bEQxc0FaamdsOVN2Nmdmb3BjLzlPNXJTRHZ0MG5UNi9LK2ZSK3VoUjVaK2I0NXZ0ZHlENEszZTdkZUF3PT0K'
const ANOTHER_PUBLIC_KEY =
  'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDE2NEJFREI0MDM1MDNCQTMKUldTak8xQUR0TzFMRmo1ZG9LZ0NvWFJxcDlsWW1xSU4rZ3RUalJRdFE1UDBTbVlqSXhSQWtiUmUK'

describe('what is put online for an update', () => {
  it('names the version, the signature and the installer beside it', () => {
    const feed = 'https://quart.example.com/updates/latest.json'
    expect(JSON.parse(latestJson('0.2.0', 'Quart_0.2.0_x64-setup.exe', SIGNATURE, feed))).toEqual({
      version: '0.2.0',
      platforms: {
        'windows-x86_64': { url: 'https://quart.example.com/updates/Quart_0.2.0_x64-setup.exe', signature: SIGNATURE },
      },
    })
  })

  it('tells a signature made with another key', () => {
    expect(keyNumber(SIGNATURE)).toMatch(/^[0-9a-f]{16}$/)
    expect(keyNumber(SIGNATURE)).toBe(keyNumber(PUBLIC_KEY))
    expect(keyNumber(SIGNATURE)).not.toBe(keyNumber(ANOTHER_PUBLIC_KEY))
  })
})
