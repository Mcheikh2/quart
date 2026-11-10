// @vitest-environment jsdom
/**
 * Team, Projects and Settings in Graduation (Plan 3 Task 5), in a DOM (jsdom). The restyle keeps
 * every form, field name and server action; these check the parts that now come from the kit
 * (errors, the role switch, the toast after a save, the team editor's row) still post and show
 * what they did, and that the first look's token names are gone.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { t } from '@quart/shared';

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const team = vi.hoisted(() => ({
  inviteAction: vi.fn(),
  reissueInviteAction: vi.fn(),
  changeRoleAction: vi.fn(),
  saveTeamAction: vi.fn(),
  deactivateAction: vi.fn(),
  createTeamAction: vi.fn(),
}));
vi.mock('@/app/(app)/team/actions', () => team);

const settings = vi.hoisted(() => ({ saveSettingsAction: vi.fn() }));
vi.mock('@/app/(app)/settings/actions', () => settings);

import { Segmented } from '@/components/Segmented';
import { ActionForm } from '@/app/(app)/ActionForm';
import { InvitePanel, InviteProvider } from '@/app/(app)/team/InvitePanel';
import { RoleSelect } from '@/app/(app)/team/RoleSelect';
import { TeamEditor } from '@/app/(app)/team/TeamEditor';
import { SettingsForm, type SettingsValues } from '@/app/(app)/settings/SettingsForm';
import { describeRecording } from '@/app/(app)/settings/view';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;

function mount(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(node));
}

beforeEach(() => {
  for (const fn of [...Object.values(team), ...Object.values(settings)]) fn.mockReset();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = '';
});

/** Types into a controlled input the way React hears it. */
function type(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    set.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function choose(select: HTMLSelectElement, value: string) {
  act(() => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function click(el: HTMLElement) {
  act(() => el.click());
}

async function submit(form: HTMLFormElement) {
  await act(async () => {
    form.requestSubmit();
  });
  // let the action's promise and the state update land
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
}

const byLabel = <T extends HTMLElement>(text: string): T => {
  const label = [...document.querySelectorAll('label')].find((l) => l.textContent === text);
  if (label) return document.getElementById(label.htmlFor) as T;
  return document.querySelector<T>(`[aria-label="${text}"]`)!;
};

const buttonNamed = (text: string) =>
  [...document.querySelectorAll('button')].find(
    (b) => b.textContent === text || b.getAttribute('aria-label') === text,
  ) as HTMLButtonElement;

describe('Segmented', () => {
  it('tells its owner which option was chosen, so a summary can follow it', () => {
    const changed = vi.fn();
    mount(
      <Segmented
        label="Flouter les captures"
        name="blur"
        value="off"
        onChange={changed}
        items={[
          { value: 'off', label: 'Non' },
          { value: 'on', label: 'Oui' },
        ]}
      />,
    );
    const yes = [...document.querySelectorAll<HTMLInputElement>('input[name="blur"]')][1]!;
    click(yes);
    expect(changed).toHaveBeenCalledWith('on');
    expect(yes.checked).toBe(true);
  });
});

describe('ActionForm', () => {
  it("shows the action's error in the kit's error style, as an alert", async () => {
    const action = vi.fn(async () => ({ error: "Entrez un nom d'équipe de 120 caractères au plus, pas déjà utilisé." }));
    mount(
      <ActionForm action={action}>
        <input name="name" defaultValue="" />
        <button type="submit">Créer l&apos;équipe</button>
      </ActionForm>,
    );
    await submit(document.querySelector('form')!);
    expect(action).toHaveBeenCalledTimes(1);
    const alert = document.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe("Entrez un nom d'équipe de 120 caractères au plus, pas déjà utilisé.");
    // the kit's error: the triangle, then the message
    expect(alert.querySelector('svg[data-icon="triangle"]')).not.toBeNull();
  });
});

describe('the invite panel', () => {
  function mountPanel(locale: 'fr' | 'en' = 'fr') {
    mount(
      <InviteProvider>
        <InvitePanel locale={locale} />
      </InviteProvider>,
    );
  }

  it('posts the same fields: an email and a role from the switch', async () => {
    team.inviteAction.mockResolvedValue({ ok: false, error: 'x' });
    mountPanel();
    expect(document.querySelector('h2')!.textContent).toBe(t('fr', 'team.invite.title'));
    const group = document.querySelector('[role="radiogroup"]')!;
    expect(group.getAttribute('aria-label')).toBe('Rôle');
    const radios = [...group.querySelectorAll<HTMLInputElement>('input[type="radio"]')];
    expect(radios.map((r) => [r.name, r.value, r.checked])).toEqual([
      ['role', 'employee', true],
      ['role', 'manager', false],
      ['role', 'admin', false],
    ]);
    // the hint follows the role
    expect(document.body.textContent).toContain(t('fr', 'team.invite.hintEmployee'));
    click(radios[1]!);
    expect(document.body.textContent).toContain(t('fr', 'team.invite.hintManager'));

    type(byLabel<HTMLInputElement>('E-mail'), 'nadia.ferjani@example.tn');
    await submit(document.querySelector('form')!);
    const sent = team.inviteAction.mock.calls[0]![0] as FormData;
    expect(sent.get('email')).toBe('nadia.ferjani@example.tn');
    expect(sent.get('role')).toBe('manager');
  });

  it("shows any refusal the action returns above the button, tied to the address, which stays filled (the seat limit's place)", async () => {
    const refusal = 'Toutes les places de votre offre sont prises (25 sur 25).';
    team.inviteAction.mockResolvedValue({ ok: false, error: refusal });
    mountPanel();
    const email = byLabel<HTMLInputElement>('E-mail');
    type(email, 'nadia.ferjani@example.tn');
    await submit(document.querySelector('form')!);

    const alert = document.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toBe(refusal);
    expect(alert.querySelector('svg[data-icon="triangle"]')).not.toBeNull();
    expect(email.getAttribute('aria-invalid')).toBe('true');
    expect(email.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
    expect(email.value).toBe('nadia.ferjani@example.tn');
    // above the button, as in the mockup
    const submitButton = document.querySelector('button[type="submit"]')!;
    expect(alert.compareDocumentPosition(submitButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('links "contactez-nous" in the seat-limit refusal to the seller, the sentence unchanged', async () => {
    const refusal =
      'Toutes les places de votre offre sont prises (25 sur 25). Libérez une place ou contactez-nous pour en ajouter.';
    team.inviteAction.mockResolvedValue({
      ok: false,
      error: refusal,
      contact: { text: 'contactez-nous', href: 'mailto:contact@quart.app' },
    });
    mountPanel();
    type(byLabel<HTMLInputElement>('E-mail'), 'nadia.ferjani@example.tn');
    await submit(document.querySelector('form')!);

    const alert = document.querySelector<HTMLElement>('[role="alert"]')!;
    expect(alert.textContent).toBe(refusal);
    const links = [...alert.querySelectorAll('a')];
    expect(links.map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['contactez-nous', 'mailto:contact@quart.app'],
    ]);
  });

  it('shows the new link once it exists, ready to copy, and frees the address field', async () => {
    team.inviteAction.mockResolvedValue({
      ok: true,
      email: 'nadia.ferjani@example.tn',
      url: 'http://localhost:3200/invite/abc',
      days: 7,
      reissued: false,
    });
    mountPanel('en');
    const email = byLabel<HTMLInputElement>('Email');
    type(email, 'nadia.ferjani@example.tn');
    await submit(document.querySelector('form')!);

    expect(email.value).toBe('');
    const link = byLabel<HTMLInputElement>(t('en', 'team.invite.linkLabel'));
    expect(link.readOnly).toBe(true);
    expect(link.value).toBe('http://localhost:3200/invite/abc');
    expect(document.body.textContent).toContain('nadia.ferjani@example.tn');
    expect(document.querySelector('b')!.textContent).toBe('nadia.ferjani@example.tn');
    expect(buttonNamed(t('en', 'team.invite.copy'))).toBeTruthy();
  });
});

describe('the role select', () => {
  it('saves at once and explains a refusal under it, in the kit error style', async () => {
    team.changeRoleAction.mockResolvedValue({ error: 'Il faut au moins un propriétaire.' });
    mount(
      <RoleSelect
        membershipId="m1"
        role="employee"
        label="Rôle de Sara Mansour"
        options={[
          { value: 'admin', label: 'Admin' },
          { value: 'employee', label: 'Membre' },
        ]}
      />,
    );
    const select = byLabel<HTMLSelectElement>('Rôle de Sara Mansour');
    choose(select, 'admin');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(team.changeRoleAction).toHaveBeenCalledWith('m1', 'admin');
    const alert = document.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe('Il faut au moins un propriétaire.');
    expect(alert.querySelector('svg[data-icon="triangle"]')).not.toBeNull();
    expect(select.value).toBe('employee');
  });
});

describe('the team editor', () => {
  it('is one row of the teams table, posting the same hidden lists', async () => {
    team.saveTeamAction.mockResolvedValue({});
    mount(
      <table>
        <tbody>
          <TeamEditor
            locale="fr"
            teamId="t1"
            name="Support"
            people={[
              { id: 'hedi', name: 'Hédi Gharbi', canManage: true },
              { id: 'sara', name: 'Sara Mansour', canManage: false },
              { id: 'karim', name: 'Karim Haddad', canManage: false },
            ]}
            initialManagers={['hedi']}
            initialMembers={['sara']}
          />
        </tbody>
      </table>,
    );
    const row = document.querySelector('tbody > tr')!;
    expect(row.querySelector('form')).not.toBeNull();
    const hidden = (name: string) =>
      [...document.querySelectorAll<HTMLInputElement>(`input[type="hidden"][name="${name}"]`)].map((i) => i.value);
    expect(hidden('teamId')).toEqual(['t1']);
    expect(hidden('managers')).toEqual(['hedi']);
    expect(hidden('members')).toEqual(['sara']);

    click(buttonNamed('Retirer Hédi Gharbi'));
    expect(hidden('managers')).toEqual([]);
    const adders = [...document.querySelectorAll<HTMLSelectElement>('select')];
    expect(adders.map((s) => s.getAttribute('aria-label'))).toEqual([
      t('fr', 'team.teams.add'),
      t('fr', 'team.teams.add'),
    ]);
    choose(adders[1]!, 'karim');
    expect(hidden('members')).toEqual(['sara', 'karim']);

    await submit(document.querySelector('form')!);
    const sent = team.saveTeamAction.mock.calls[0]![0] as FormData;
    expect(sent.getAll('members')).toEqual(['sara', 'karim']);
    expect(sent.getAll('managers')).toEqual([]);
  });
});

describe('the settings form', () => {
  const initial: SettingsValues = {
    name: 'Medina Digital',
    timezone: 'Africa/Tunis',
    weekdays: [1, 2, 3, 4, 5],
    startMinute: 540,
    endMinute: 1080,
    tracking: {
      screenshotsPer10Min: 1,
      blurScreenshots: false,
      idleMinutes: 5,
      trackWindowTitles: false,
      trackFullUrls: false,
    },
    retentionDays: 183,
  };

  function mountForm() {
    mount(
      <SettingsForm
        locale="fr"
        initial={initial}
        nowIso="2026-11-05T13:32:00.000Z"
        zones={{
          common: [{ value: 'Africa/Tunis', label: 'Tunis (UTC+01:00)' }],
          all: [{ value: 'Europe/Paris', label: 'Europe/Paris (UTC+01:00)' }],
        }}
      />,
    );
  }

  it('keeps every field the action reads, under the same names', () => {
    mountForm();
    const form = document.querySelector('form')!;
    const names = [...form.elements].map((e) => (e as HTMLInputElement).name).filter(Boolean);
    expect([...new Set(names)]).toEqual([
      'name',
      'timezone',
      'day',
      'start',
      'end',
      'screenshots',
      'blur',
      'idle',
      'titles',
      'urls',
      'retention',
    ]);
    expect(names.filter((n) => n === 'day')).toHaveLength(7);
    const data = new FormData(form);
    expect(data.getAll('day')).toEqual(['1', '2', '3', '4', '5']);
    expect([data.get('screenshots'), data.get('blur'), data.get('titles'), data.get('urls')]).toEqual([
      '1',
      'off',
      'off',
      'off',
    ]);
    expect([data.get('start'), data.get('end'), data.get('idle'), data.get('retention')]).toEqual([
      '09:00',
      '18:00',
      '5',
      '183',
    ]);
    // the time zones keep their two groups
    expect([...form.querySelectorAll('optgroup')].map((g) => g.label)).toEqual([
      t('fr', 'settings.company.zonesCommon'),
      t('fr', 'settings.company.zonesAll'),
    ]);
    // the on/off choices are the kit's radio groups, named after their row
    expect([...form.querySelectorAll('[role="radiogroup"]')].map((g) => g.getAttribute('aria-label'))).toEqual([
      t('fr', 'settings.tracking.screenshots.title'),
      t('fr', 'settings.tracking.blur.title'),
      t('fr', 'settings.tracking.titles.title'),
      t('fr', 'settings.tracking.urls.title'),
    ]);
  });

  it('the summary of what Quart records follows the switches', () => {
    mountForm();
    const sharp = describeRecording('fr', initial.tracking, 183).items[0]!;
    const blurred = describeRecording('fr', { ...initial.tracking, blurScreenshots: true }, 183).items[0]!;
    expect(document.body.textContent).toContain(sharp);
    click([...document.querySelectorAll<HTMLInputElement>('input[name="blur"]')].find((r) => r.value === 'on')!);
    expect(document.body.textContent).toContain(blurred);
    expect(document.body.textContent).not.toContain(sharp);
  });

  it('a half-typed time is said once, under the row, and tied to the field that holds it', () => {
    mountForm();
    const end = byLabel<HTMLInputElement>(t('fr', 'settings.schedule.end'));
    type(end, '06:0');
    const alerts = [...document.querySelectorAll('[role="alert"]')];
    expect(alerts.map((a) => a.textContent)).toEqual([t('fr', 'settings.error.time')]);
    expect(end.getAttribute('aria-invalid')).toBe('true');
    expect(end.getAttribute('aria-describedby')?.split(' ')).toContain(alerts[0]!.id);
    const start = byLabel<HTMLInputElement>(t('fr', 'settings.schedule.start'));
    expect(start.getAttribute('aria-invalid')).toBeNull();
    type(end, '06:00');
    expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
    expect(end.getAttribute('aria-invalid')).toBeNull();
  });

  it('confirms a save with a toast, and shows a refused save as an alert', async () => {
    settings.saveSettingsAction.mockResolvedValueOnce({ saved: true });
    mountForm();
    expect(document.body.textContent).not.toContain(t('fr', 'settings.saved'));
    await submit(document.querySelector('form')!);
    expect(settings.saveSettingsAction).toHaveBeenCalledTimes(1);
    expect((settings.saveSettingsAction.mock.calls[0]![1] as FormData).get('name')).toBe('Medina Digital');
    // the kit's toast: its live region gets the message just after it appears
    await act(async () => {
      await new Promise((r) => setTimeout(r, 150));
    });
    const status = document.querySelector('[role="status"]')!;
    expect(status.textContent).toBe(t('fr', 'settings.saved'));
    // closing it removes it
    click(buttonNamed('Close'));
    expect(document.body.textContent).not.toContain(t('fr', 'settings.saved'));

    settings.saveSettingsAction.mockResolvedValueOnce({ error: t('fr', 'settings.error.idle') });
    await submit(document.querySelector('form')!);
    const alert = document.querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(t('fr', 'settings.error.idle'));
    expect(alert.querySelector('svg[data-icon="triangle"]')).not.toBeNull();
  });
});

describe("the first look's token names", () => {
  const src = join(__dirname, '../src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : /\.(css|tsx?)$/.test(f) ? [p] : [];
    });

  it('are used nowhere, and their alias file is gone', () => {
    const legacy = /--(enamel|card|pencil|rule-2|red)\b/;
    const users = files(src).filter((f) => legacy.test(readFileSync(f, 'utf8')));
    expect(users).toEqual([]);
    expect(existsSync(join(src, 'styles/tokens.css'))).toBe(false);
    expect(readFileSync(join(src, 'app/globals.css'), 'utf8')).not.toMatch(/styles\/tokens\.css/);
  });
});
