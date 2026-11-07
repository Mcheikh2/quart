import { describe, it, expect } from 'vitest';
import { en } from '../src/i18n/en';
import { fr } from '../src/i18n/fr';
import { pickLocale, t } from '../src/i18n';

function flatten(o: object, prefix = ''): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') Object.assign(out, flatten(v, key));
    else out[key] = v;
  }
  return out;
}

describe('i18n', () => {
  it('fr and en have identical keys and no empty values', () => {
    const e = flatten(en);
    const f = flatten(fr);
    expect(Object.keys(f).sort()).toEqual(Object.keys(e).sort());
    for (const v of [...Object.values(e), ...Object.values(f)]) {
      expect(typeof v).toBe('string');
      expect((v as string).trim()).not.toBe('');
    }
  });
  it('interpolates', () => {
    expect(t('fr', 'today.lateNote', { time: '9:00' })).toBe('Début prévu à 9:00, aucun pointage');
    expect(t('en', 'today.lateNote', { time: '9:00' })).toBe('Expected at 9:00, not in yet');
  });
  it('picks locale', () => {
    expect(pickLocale('fr-FR,fr;q=0.9')).toBe('fr');
    expect(pickLocale(null)).toBe('en');
    expect(pickLocale('en-US,fr;q=0.5')).toBe('en');
  });
});
