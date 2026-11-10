import { describe, expect, it } from 'vitest'
import { buildDefines, devRendererUrl, runtimeConfig } from '../src/main/config/app-config'

describe('buildDefines (electron.vite.config.ts)', () => {
  it('puts the server address and the update feed into the build, defaulting to this computer and no updates', () => {
    expect(buildDefines({})).toEqual({
      __QUART_DEFAULT_API_URL__: JSON.stringify('http://localhost:3000'),
      __QUART_UPDATE_URL__: JSON.stringify(''),
      __QUART_SELLER_CONTACT__: JSON.stringify('contact@quart.app'),
    })
    expect(
      buildDefines({
        QUART_API_URL: ' https://Quart.Example.com/ ',
        QUART_UPDATE_URL: 'https://updates.example.com/quart/',
        QUART_SELLER_CONTACT: 'ventes@quart.tn',
      }),
    ).toEqual({
      __QUART_DEFAULT_API_URL__: JSON.stringify('https://quart.example.com'),
      __QUART_UPDATE_URL__: JSON.stringify('https://updates.example.com/quart/'),
      __QUART_SELLER_CONTACT__: JSON.stringify('ventes@quart.tn'),
    })
  })

  it('fails the build for an address that is not https (http only on this computer)', () => {
    expect(() => buildDefines({ QUART_API_URL: 'http://quart.example.com' })).toThrow(/QUART_API_URL/)
    expect(() => buildDefines({ QUART_API_URL: 'ftp://quart.example.com' })).toThrow(/QUART_API_URL/)
    expect(() => buildDefines({ QUART_UPDATE_URL: 'http://updates.example.com' })).toThrow(/QUART_UPDATE_URL/)
    expect(() => buildDefines({ QUART_UPDATE_URL: 'not a url' })).toThrow(/QUART_UPDATE_URL/)
    expect(buildDefines({ QUART_API_URL: 'http://127.0.0.1:3100' }).__QUART_DEFAULT_API_URL__).toBe(
      JSON.stringify('http://127.0.0.1:3100'),
    )
  })
})

describe('runtimeConfig (index.ts)', () => {
  const built = { apiUrl: 'https://quart.example.com', updateUrl: 'https://updates.example.com/q' }
  const env = {
    QUART_API_URL: 'http://localhost:3100',
    QUART_UPDATE_URL: 'http://localhost:9000/updates',
    ELECTRON_RENDERER_URL: 'http://localhost:5173',
  }

  it('a packaged app uses what was built in and ignores the environment', () => {
    expect(runtimeConfig({ packaged: true, env, built })).toEqual({
      apiUrl: 'https://quart.example.com',
      updateUrl: 'https://updates.example.com/q',
    })
    expect(runtimeConfig({ packaged: true, env: {}, built: { apiUrl: built.apiUrl, updateUrl: '' } }).updateUrl).toBeNull()
  })

  it('in development the environment overrides it, when it is a valid address', () => {
    expect(runtimeConfig({ packaged: false, env, built })).toEqual({
      apiUrl: 'http://localhost:3100',
      updateUrl: 'http://localhost:9000/updates',
    })
    expect(runtimeConfig({ packaged: false, env: { QUART_API_URL: 'http://evil.example.com' }, built }).apiUrl).toBe(built.apiUrl)
    expect(runtimeConfig({ packaged: false, env: {}, built })).toEqual(built)
  })

  it('the dev server page is trusted only in development', () => {
    expect(devRendererUrl(false, env)).toBe('http://localhost:5173')
    expect(devRendererUrl(true, env)).toBeUndefined()
    expect(devRendererUrl(false, {})).toBeUndefined()
    expect(devRendererUrl(false, { ELECTRON_RENDERER_URL: '  ' })).toBeUndefined()
  })
})
