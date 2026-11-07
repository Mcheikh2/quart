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
  legend: {
    work: 'Travail',
    idle: 'Inactif',
    manual: 'Temps manuel',
    screenshot: "Capture d'écran",
  },
};
