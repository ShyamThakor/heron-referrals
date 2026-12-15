const paths = {
  brand: 'M3 17c5 0 8-3 10-8 1-2 3-3 5-2l3 1-4 2c-2 6-6 9-11 9H3m8-4 1 5m2-14 2-2',
  referrals: 'M7 3h7l4 4v14H6V3h1zm7 0v5h4M9 12h6m-6 4h6',
  overdue: 'M12 8v4l3 2m6-2a9 9 0 1 1-18 0 9 9 0 0 1 18 0Z',
  booking: 'M4 6h16v14H4zM4 10h16M8 4v4m8-4v4m-7 7h6',
  reports: 'M4 4v16h16M8 16v-4m4 4V8m4 8V5',
  exports: 'M12 3v12m-4-4 4 4 4-4M5 15v5h14v-5',
  users: 'M16 20v-2a4 4 0 0 0-4-4H7a4 4 0 0 0-4 4v2m14-6a4 4 0 0 1 4 4v2M13 7a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Zm3-3a3 3 0 0 1 0 6',
  rules: 'M4 6h16M4 12h16M4 18h16M9 4v4m6 2v4m-7 2v4',
  integrations: 'M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2m3 5a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2',
  audit: 'M6 5h12v16H6zM9 5V3h6v2m-6 6h6m-6 4h6',
  settings: 'M4 21h16M6 21V4h12v17M9 8h1m4 0h1m-6 4h1m4 0h1m-6 4h1m4 0h1',
  logout: 'M11 4H5v16h6m4-12 4 4-4 4m4-4H9',
  menu: 'M4 6h16M4 12h16M4 18h16',
  close: 'm6 6 12 12M18 6 6 18',
  plus: 'M12 5v14M5 12h14',
  chevronLeft: 'm15 5-7 7 7 7',
  chevronRight: 'm9 5 7 7-7 7',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
} as const;

export type IconName = keyof typeof paths;

export function Icon({ name }: { name: IconName }) {
  return <svg className="ui-icon" width="20" height="20" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={paths[name]} />
  </svg>;
}
