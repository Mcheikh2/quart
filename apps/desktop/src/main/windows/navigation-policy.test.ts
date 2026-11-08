import { describe, expect, it } from 'vitest'
import { isAppUrl, isExternalAllowed } from './navigation-policy'

const policy = {
  devServerUrl: 'http://localhost:5173/',
  rendererDirUrl: 'file:///C:/app/out/renderer/'
}
const prod = { rendererDirUrl: policy.rendererDirUrl }

describe('isAppUrl', () => {
  it('allows the dev server origin', () => {
    expect(isAppUrl('http://localhost:5173/#/x', policy)).toBe(true)
  })
  it('allows the bundled renderer file', () => {
    expect(isAppUrl('file:///C:/app/out/renderer/index.html', prod)).toBe(true)
  })
  it('denies other files, other origins, other schemes', () => {
    expect(isAppUrl('file:///C:/Windows/win.ini', prod)).toBe(false)
    expect(isAppUrl('https://example.com', policy)).toBe(false)
    expect(isAppUrl('http://localhost:5174/', policy)).toBe(false)
    expect(isAppUrl('javascript:alert(1)', policy)).toBe(false)
    expect(isAppUrl('not a url', policy)).toBe(false)
  })
  it('denies the dev origin in production', () => {
    expect(isAppUrl('http://localhost:5173/', prod)).toBe(false)
  })
})

describe('isExternalAllowed', () => {
  it('denies everything while the allow-list is empty', () => {
    expect(isExternalAllowed('https://example.com', prod)).toBe(false)
  })
  it('allows listed https hosts only', () => {
    const p = { ...prod, externalAllowList: ['quart.example'] }
    expect(isExternalAllowed('https://quart.example/x', p)).toBe(true)
    expect(isExternalAllowed('http://quart.example/x', p)).toBe(false)
  })
})
