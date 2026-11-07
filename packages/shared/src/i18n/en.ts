export const en = {
  nav: {
    today: 'Today',
    timesheets: 'Timesheets',
    screenshots: 'Screenshots',
    reports: 'Reports',
    projects: 'Projects',
    team: 'Team',
    settings: 'Settings',
  },
  range: {
    day: 'Day',
    week: 'Week',
    month: 'Month',
  },
  today: {
    todo: 'To do',
    lateNote: 'Expected at {time}, not in yet',
    stoppedNote: 'Stopped at {time}',
    summary: {
      working: '{count} working right now',
      stopped: '{count} stopped',
      notIn: '{count} not in yet',
      onLeave: '{count} on leave',
    },
  },
  invite: {
    subject: '{inviter} invited you to join {company} on Quart',
    body: '{inviter} invited you to join {company} on Quart.\n\nOpen this link to create your account:\n{url}\n\nThe link expires in {days} days.',
  },
  legend: {
    work: 'Work',
    idle: 'Idle',
    manual: 'Manual time',
    screenshot: 'Screenshot',
  },
} as const;
