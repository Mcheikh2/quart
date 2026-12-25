/**
 * What the desktop app's sign-in page accepts from its address (`/connect?port&state&challenge&
 * device&platform`, RFC 8252), where it may send the browser afterwards, and the log-in's `next`,
 * which must never lead anywhere but back to that page.
 */
import { describe, expect, it } from 'vitest';
import { callbackUrl } from '@/app/(auth)/connect/callback';
import { connectPath, loginPath, nextAfterLogin, readConnectRequest } from '@/app/(auth)/connect/request';

const STATE = 'S'.repeat(43);
const CHALLENGE = 'c-_9'.repeat(11).slice(0, 43);
const good = { port: '51234', state: STATE, challenge: CHALLENGE, device: 'PC-SARA', platform: 'windows' };
const PATH = `/connect?port=51234&state=${STATE}&challenge=${CHALLENGE}&device=PC-SARA&platform=windows`;

describe('the /connect address', () => {
  it('takes a whole request, the name trimmed and anything else dropped', () => {
    expect(readConnectRequest(good)).toEqual(good);
    expect(readConnectRequest({ ...good, device: '  PC-SARA ', next: 'https://evil.example', host: 'evil.example' })).toEqual(good);
    expect(readConnectRequest({ ...good, device: "Le PC d'Anaïs & Co #2 <b>" })?.device).toBe("Le PC d'Anaïs & Co #2 <b>");
    expect(readConnectRequest({ ...good, platform: 'macos' })?.platform).toBe('macos');
    for (const port of ['1024', '65535']) expect(readConnectRequest({ ...good, port })?.port).toBe(port);
  });

  it('refuses anything missing, repeated or out of its form', () => {
    const bad: Array<[keyof typeof good, unknown[]]> = [
      // a port is what follows "http://127.0.0.1:": digits only, never one a system service uses
      ['port', ['', '0', '80', '443', '1023', '65536', '99999', '051234', '+5123', '5123.0', '5e4', ' 51234', '51234 ', '51234\n', '51234@evil.example', '51234/x', '٥١٢٣٤', 51234]],
      ['state', ['', STATE.slice(1), `${STATE}S`, `${STATE.slice(1)}=`, `${STATE.slice(1)}&`, `${STATE.slice(1)}\n`]],
      ['challenge', ['', CHALLENGE.slice(1), `${CHALLENGE}c`, `${CHALLENGE.slice(1)}+`]],
      ['device', ['', '   ', '\u0000\u200b', 'x'.repeat(121), {}]],
      ['platform', ['', 'linux', 'Windows']],
    ];
    for (const [name, values] of bad) {
      for (const value of [undefined, null, [good[name], good[name]], ...values]) {
        expect(readConnectRequest({ ...good, [name]: value }), `${name}: ${JSON.stringify(value)}`).toBeNull();
      }
    }
    for (const input of [undefined, null, '', PATH, [], 1]) expect(readConnectRequest(input)).toBeNull();
  });

  it('a name loses the characters nobody sees: they could reverse it, and Postgres refuses NUL', () => {
    for (const mark of ['\u0000', '\n', '\u009f', '\u202e', '\u2066', '\u200b', '\u200f', '\ufeff']) {
      expect(readConnectRequest({ ...good, device: `PC-${mark}SARA` }), JSON.stringify(mark)).toEqual(good);
    }
  });

  it('is written back the same', () => {
    expect(connectPath(good as NonNullable<ReturnType<typeof readConnectRequest>>)).toBe(PATH);
    const odd = readConnectRequest({ ...good, device: 'A&next=//evil.example#é' })!;
    expect(readConnectRequest(Object.fromEntries(new URL(connectPath(odd), 'https://quart.test').searchParams))).toEqual(odd);
  });
});

describe('the way back to the app', () => {
  const request = readConnectRequest(good)!;

  it('goes to 127.0.0.1 on the app’s port, with the state', () => {
    expect(callbackUrl(request, { code: 'K'.repeat(43) })).toBe(`http://127.0.0.1:51234/callback?code=${'K'.repeat(43)}&state=${STATE}`);
    expect(callbackUrl(request, { error: 'cancelled' })).toBe(`http://127.0.0.1:51234/callback?error=cancelled&state=${STATE}`);
  });
});

describe('next, after the log-in', () => {
  it('accepts this page’s own address and nothing around it', () => {
    expect(nextAfterLogin(PATH)).toBe(PATH);
    expect(loginPath(readConnectRequest(good)!)).toBe(`/login?next=${encodeURIComponent(PATH)}`);
    // rebuilt from the checked values: what was added to the address is gone
    expect(nextAfterLogin(`${PATH}&next=https%3A%2F%2Fevil.example&redirect_url=//evil.example`)).toBe(PATH);
  });

  it('refuses every way off the site or to another page', () => {
    const query = PATH.slice('/connect'.length);
    const refused: unknown[] = [
      undefined, null, '', '/', '/today', '/admin', '/api/v1/me', [PATH, PATH], { toString: () => PATH },
      // another host, however it is written
      `//evil.example/connect${query}`, `///evil.example/connect${query}`, `/\\evil.example/connect${query}`, `\\\\evil.example/connect${query}`,
      `https://evil.example/connect${query}`, `https:/connect${query}`, `//connect${query}`, `/\t/evil.example/connect${query}`, `/\n/evil.example${query}`,
      `%2F%2Fevil.example/connect${query}`, `/%2Fevil.example/connect${query}`, `/%5Cevil.example/connect${query}`,
      `javascript:alert(1)//connect${query}`, `data:text/html,/connect${query}`, `quart-auth://connect${query}`,
      `@evil.example/connect${query}`, `.evil.example/connect${query}`,
      // another page of this site
      `/connect/..//evil.example${query}`, `/connect/../admin${query}`, `/connect/done${query}`, `/connectx${query}`, `/Connect${query}`, `/./connect${query}`,
      ` ${PATH}`, `\u00a0${PATH}`, `/connect`, `/connect#${query}`, `/connect%3F${query.slice(1)}`,
      // the right page with a request it would refuse
      '/connect?', '/connect?//evil.example', '/connect?https://evil.example', PATH.replace('51234', '80'), PATH.replace('51234', '51234%40evil.example'),
      `${PATH}&port=51235`, `${PATH}&state=${STATE}`, PATH.replace('&platform=windows', ''),
    ];
    for (const value of refused) expect(nextAfterLogin(value), String(value)).toBeNull();
  });

  it('whatever it accepts stays on the site', () => {
    for (const device of ['//evil.example', '\\\\evil.example', 'https://evil.example', '../../admin', '#@evil.example', '%2F%2Fevil.example']) {
      const next = nextAfterLogin(`/connect?port=51234&state=${STATE}&challenge=${CHALLENGE}&device=${encodeURIComponent(device)}&platform=windows`)!;
      const url = new URL(next, 'https://quart.test');
      expect([url.origin, url.pathname, url.hash]).toEqual(['https://quart.test', '/connect', '']);
      expect(url.searchParams.get('device')).toBe(device);
    }
  });
});
