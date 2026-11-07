import type { Messages } from './index';

// Gender-neutral French: a name doesn't tell us someone's gender.
export const fr: Messages = {
  nav: {
    today: "Aujourd'hui",
    timesheets: 'Feuilles de temps',
    screenshots: 'Captures',
    reports: 'Rapports',
    projects: 'Projets',
    team: 'Équipe',
    settings: 'Paramètres',
  },
  range: {
    day: 'Jour',
    week: 'Semaine',
    month: 'Mois',
  },
  today: {
    todo: 'À traiter',
    lateNote: 'Début prévu à {time}, aucun pointage',
    stoppedNote: 'Arrêt à {time}',
    summary: {
      working: '{count} au travail en ce moment',
      stopped: '{count} en arrêt',
      notIn: '{count} sans pointage',
      onLeave: '{count} en congé',
    },
  },
  invite: {
    subject: '{inviter} vous invite à rejoindre {company} sur Quart',
    body: '{inviter} vous invite à rejoindre {company} sur Quart.\n\nOuvrez ce lien pour créer votre compte :\n{url}\n\nCe lien expire dans {days} jours.',
  },
  legend: {
    work: 'Travail',
    idle: 'Inactif',
    manual: 'Temps manuel',
    screenshot: "Capture d'écran",
  },
};
