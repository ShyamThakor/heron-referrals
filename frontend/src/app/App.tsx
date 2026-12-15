import { ReferralUploadPage } from '../pages/ReferralUploadPage';
import { ReferralIntakePage } from '../pages/ReferralIntakePage';
import { OrganisationTime } from '../components/OrganisationTime';
import { ReportsPage } from '../pages/ReportsPage';
import { ExportsPage } from '../pages/ExportsPage';
import { UsersPage } from '../pages/UsersPage';
import { TriageRulesPage } from '../pages/TriageRulesPage';
import { IntegrationsPage } from '../pages/IntegrationsPage';
import { AuditPage } from '../pages/AuditPage';
import { ReferralLiveProvider } from './live';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createApi, ApiError, errorMessage, restoreSession, type User } from './api';
import { label, referralIdPattern } from './format';
import { SignInPage } from '../pages/SignInPage';
import { BookingPage } from '../pages/BookingPage';
import { ReferralListPage } from '../pages/ReferralListPage';
import { OverduePage } from '../pages/OverduePage';
import { SettingsPage } from '../pages/SettingsPage';
import { AppLayout, type NavigationItem } from '../components/AppLayout';
import { Loading, ReadError } from '../components/ReadState';

type Session = { accessToken: string; user: User; identity: number };
type Authentication =
  | { type: 'restoring' | 'unavailable' | 'signed-out' | 'expired' }
  | { type: 'authenticated'; session: Session };

const sessionKey = 'heron-referrals.access-token';

function readStoredToken() {
  try { return window.sessionStorage.getItem(sessionKey); }
  catch { return null; }
}

function storeToken(token: string | null) {
  try {
    if (token) window.sessionStorage.setItem(sessionKey, token);
    else window.sessionStorage.removeItem(sessionKey);
  } catch {
    // Keep the in-memory session usable when browser storage is unavailable.
  }
}

export function App() {
  const [route, setRoute] = useState(() => window.location.hash.slice(1));
  const [authentication, setAuthentication] = useState<Authentication>({ type: 'restoring' });
  const session = authentication.type === 'authenticated' ? authentication.session : null;
  const nextSessionIdentity = useRef(0);
  const activeSessionIdentity = useRef<number | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const acceptSession = useCallback((credentials: Omit<Session, 'identity'>) => {
    const identity = ++nextSessionIdentity.current;
    activeSessionIdentity.current = identity;
    setSessionError('');
    setAuthentication({ type: 'authenticated', session: { ...credentials, identity } });
  }, []);
  const endSession = useCallback((identity: number, type: 'signed-out' | 'expired') => {
    if (activeSessionIdentity.current !== identity) return;
    activeSessionIdentity.current = null;
    storeToken(null);
    setAuthentication({ type });
  }, []);
  const expire = useCallback(() => {
    if (session) endSession(session.identity, 'expired');
  }, [session, endSession]);
  const api = useMemo(() => session ? createApi(session.accessToken, expire) : null, [session, expire]);

  useEffect(() => {
    if (authentication.type !== 'restoring') return;
    const token = readStoredToken();
    if (!token) {
      setAuthentication({ type: 'signed-out' });
      return;
    }
    const controller = new AbortController();
    void restoreSession(token, controller.signal).then((credentials) => {
      if (!controller.signal.aborted) acceptSession(credentials);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof ApiError && error.status === 401) {
        storeToken(null);
        setAuthentication({ type: 'expired' });
      } else {
        setAuthentication({ type: 'unavailable' });
      }
    });
    return () => controller.abort();
  }, [authentication.type, acceptSession]);

  useEffect(() => {
    const readHash = () => setRoute(window.location.hash.slice(1));
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, []);

  if (authentication.type === 'restoring' || authentication.type === 'unavailable') {
    return <main className="sign-in-layout">
      <section className="sign-in-card" aria-label="Session restoration">
        {authentication.type === 'restoring'
          ? <Loading>Checking your session…</Loading>
          : <ReadError message="Could not check your session. Try again." retry={() => setAuthentication({ type: 'restoring' })} />}
      </section>
    </main>;
  }
  if (!session || !api) return <SignInPage expired={authentication.type === 'expired'} onSignedIn={(signedIn) => {
    storeToken(signedIn.accessToken);
    acceptSession(signedIn);
  }} />;

  const { user, identity } = session;
  const canSchedule = user.role === 'admin' || user.role === 'coordinator';
  const adminNavigation: NavigationItem[] = [
    { path: '/reports', name: 'Reports', icon: 'reports' },
    { path: '/csv-exports', name: 'CSV exports', icon: 'exports' },
    { path: '/users', name: 'Staff users', icon: 'users' },
    { path: '/triage-rules', name: 'Triage rules', icon: 'rules' },
    { path: '/integrations', name: 'Integrations', icon: 'integrations' },
    { path: '/audit', name: 'Audit history', icon: 'audit' },
    { path: '/settings', name: 'Organisation settings', icon: 'settings' },
  ];
  const workflowNavigation: NavigationItem[] = [{ path: '/referrals', name: 'Referrals', icon: 'referrals' }];
  if (canSchedule) workflowNavigation.push(
    { path: '/overdue', name: 'Overdue referrals', icon: 'overdue' },
    { path: '/booking', name: 'Booking', icon: 'booking' },
  );
  const navigation = [...workflowNavigation, ...(user.role === 'admin' ? adminNavigation : [])];
  const [active, search] = ((route === '/' ? '' : route) || navigation[0]?.path || '/').split('?', 2);
  const admin = user.role === 'admin';
  const bookingId = /^\/booking\/([^/]+)$/.exec(active)?.[1];
  const bookingRoute = active === '/booking' || bookingId !== undefined;

  async function logout() {
    if (!api || !session) return;
    setSigningOut(true);
    setSessionError('');
    try {
      await api.signOut();
      endSession(session.identity, 'signed-out');
    } catch (error) {
      if (activeSessionIdentity.current === session.identity) setSessionError(errorMessage(error));
    } finally {
      setSigningOut(false);
    }
  }

  const intakeId = /^\/referrals\/([^/]+)\/review$/.exec(active)?.[1];
  const intakeRoute = active === '/referrals/new' || intakeId !== undefined;

  function content() {
    if ((adminNavigation.some(({ path }) => path === active) && user.role !== 'admin') || ((active === '/overdue' || bookingRoute || intakeRoute) && !canSchedule)) {
      return <section className="panel"><h1>Access restricted</h1><p>Your role doesn’t have access to this page.</p></section>;
    }
    if (active === '/referrals/new') return <ReferralUploadPage key={identity} api={api!} />;
    if (intakeId && referralIdPattern.test(intakeId)) return <OrganisationTime key={identity} api={api!}>{(timezone) =>
      <ReferralIntakePage api={api!} id={intakeId} timezone={timezone} uploaded={search === 'uploaded=1'} />}
    </OrganisationTime>;
    const detailId = /^\/referrals\/([^/]+)$/.exec(active)?.[1];
    if (detailId && referralIdPattern.test(detailId)) return <OrganisationTime key={identity} api={api!}>{(timezone) =>
      <BookingPage api={api!} id={detailId} timezone={timezone} readOnly canAudit={admin} canReview={canSchedule} canReadNotes={user.role !== 'coordinator'} />}
    </OrganisationTime>;
    if (active === '/referrals') return <ReferralListPage key={identity} api={api!} role={user.role} />;
    if (active === '/reports') return <ReportsPage api={api!} />;
    if (active === '/csv-exports') return <OrganisationTime key={identity} api={api!}>{(timezone) =>
      <ExportsPage api={api!} timezone={timezone} />}
    </OrganisationTime>;
    if (active === '/users') return <UsersPage api={api!} actorId={user.id} />;
    if (active === '/triage-rules') return <TriageRulesPage api={api!} />;
    if (active === '/integrations') return <OrganisationTime key={identity} api={api!}>{(timezone) =>
      <IntegrationsPage api={api!} timezone={timezone} />}
    </OrganisationTime>;
    if (active === '/audit') return <OrganisationTime key={identity} api={api!}>{(timezone) =>
      <AuditPage key={search} api={api!} user={user} timezone={timezone} search={search} />}
    </OrganisationTime>;
    if (active === '/settings') return <SettingsPage api={api!} />;
    if (active === '/overdue') return <OrganisationTime key={identity} api={api!}>{(timezone) =>
      <OverduePage api={api!} timezone={timezone} />}
    </OrganisationTime>;
    if (bookingRoute && (!bookingId || referralIdPattern.test(bookingId))) {
      if (!bookingId) return <BookingPage api={api!} canAudit={admin} />;
      return <OrganisationTime key={identity} api={api!}>{(timezone) =>
        <BookingPage api={api!} id={bookingId} timezone={timezone} canAudit={admin} canReview={canSchedule} canReadNotes={admin}
          openAppointment={search === 'appointment=open'} />}
      </OrganisationTime>;
    }
    return <section className="panel"><h1>Page not found</h1><p>Choose a page from the navigation.</p></section>;
  }

  const current = navigation.find(({ path }) => active === path ||
    (path === '/booking' && bookingRoute) || (path === '/referrals' && active.startsWith('/referrals/')));
  const groups = [{ title: 'Referral workspace', items: workflowNavigation }];
  if (admin) groups.push({ title: 'Administration', items: adminNavigation });

  return (
    <AppLayout groups={groups} current={current} userName={user.name} role={label(user.role)}
      signingOut={signingOut} onSignOut={logout}>
      <ReferralLiveProvider token={session.accessToken} expire={expire}>
        <main id="main-content" className="container workspace" tabIndex={-1} key={active}>
          {sessionError && <p className="notice error" role="alert">{sessionError}</p>}
          {content()}
        </main>
      </ReferralLiveProvider>
    </AppLayout>
  );
}
