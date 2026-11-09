import { describe, expect, it } from 'vitest'
import { parseServerUrl, serverHost } from '../src/shared/server-url'

describe('server address', () => {
  it('accepts https anywhere and http only on this computer, normalised', () => {
    expect(parseServerUrl('https://quart.carthagestudio.tn')).toBe('https://quart.carthagestudio.tn')
    expect(parseServerUrl('  https://Quart.Example.com/  ')).toBe('https://quart.example.com')
    expect(parseServerUrl('https://example.com:8443/quart/')).toBe('https://example.com:8443/quart')
    expect(parseServerUrl('http://localhost:3100')).toBe('http://localhost:3100')
    expect(parseServerUrl('http://127.0.0.1:3000/')).toBe('http://127.0.0.1:3000')
    expect(parseServerUrl('http://[::1]:3000')).toBe('http://[::1]:3000')
  })

  it('refuses http to another host, other schemes, credentials, queries and junk', () => {
    for (const bad of [
      'http://quart.example.com',
      'http://192.168.1.10:3000',
      'http://localhost.evil.com',
      'ftp://quart.example.com',
      'file:///C:/quart',
      'javascript:alert(1)',
      'https://user:pw@quart.example.com',
      'https://quart.example.com/?next=x',
      'https://quart.example.com/#x',
      'quart.example.com',
      '',
      '   ',
      `https://${'a'.repeat(2100)}.com`,
    ]) {
      expect(parseServerUrl(bad), bad).toBeNull()
    }
  })

  it('names the host for the footer', () => {
    expect(serverHost('https://quart.carthagestudio.tn')).toBe('quart.carthagestudio.tn')
    expect(serverHost('http://localhost:3100')).toBe('localhost:3100')
  })
})
