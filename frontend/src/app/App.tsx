import { useEffect, useMemo, useState } from 'react';
import { createApi, ApiError, errorMessage, type User } from './api';
import { label, referralIdPattern } from './format';
import { SignInPage } from '../pages/SignInPage';
import { BookingPage } from '../pages/BookingPage';
import { OverduePage } from '../pages/OverduePage';
import { SettingsPage } from '../pages/SettingsPage';

type Session = { accessToken: string; user: User };

export function App() {
  const [route, setRoute] = useState(() => window.location.hash.slice(1));
  const [session, setSession] = useState<Session | null>(null);
  const [expired, setExpired] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [sessionError, setSessionError] = useState('');
  const token = session?.accessToken;
  const api = useMemo(() => token ? createApi(token, () => {
    setExpired(true);
    setSession((current) => current?.accessToken === token ? null : current);
  }) : null, [token]);

  useEffect(() => {
    const readHash = () => setRoute(window.location.hash.slice(1));
    window.addEventListener('hashchange', readHash);
    return () => window.removeEventListener('hashchange', readHash);
  }, []);

  if (!session || !api) return <SignInPage expired={expired} onSignedIn={(signedIn) => {
    setSessionError('');
    setExpired(false);
    setSession(signedIn);
  }} />;

  const { user } = session;
  const canSchedule = user.role === 'admin' || user.role === 'coordinator';
  const navigation = [
    ...(canSchedule ? [{ path: '/overdue', name: 'Overdue referrals' }, { path: '/booking', name: 'Booking' }] : []),
    ...(user.role === 'admin' ? [{ path: '/settings', name: 'Organisation settings' }] : []),
  ];
  const active = (route === '/' ? '' : route) || navigation[0]?.path || '/';
  const bookingId = /^\/booking\/([^/]+)$/.exec(active)?.[1];
  const bookingRoute = active === '/booking' || bookingId !== undefined;

  async function logout() {
    if (!api) return;
    setSigningOut(true);
    setSessionError('');
    try {
      await api.signOut();
      setSession(null);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) setSessionError(errorMessage(error));
    } finally {
      setSigningOut(false);
    }
  }

  function content() {
    if ((active === '/settings' && user.role !== 'admin') || ((active === '/overdue' || bookingRoute) && !canSchedule)) {
      return <section className="panel"><h1>Access restricted</h1><p>Your role doesn’t have access to this page.</p></section>;
    }
    if (active === '/settings') return <SettingsPage api={api!} />;
    if (active === '/overdue') return <OverduePage api={api!} timezone={user.timezone} />;
    if (bookingRoute && (!bookingId || referralIdPattern.test(bookingId))) {
      return <BookingPage api={api!} id={bookingId} timezone={user.timezone} />;
    }
    if (active === '/') return <section className="panel"><h1>Heron Referrals</h1><p>Your role doesn’t have access to booking, overdue referrals, or organisation settings.</p></section>;
    return <section className="panel"><h1>Page not found</h1><p>Choose a page from the navigation.</p></section>;
  }

  return (
    <>
      <header className="app-header">
        <div className="container header-inner">
          <a className="brand" href="#/">Heron Referrals</a>
          <div className="account">
            <div><strong>{user.name}</strong><span>{label(user.role)}</span></div>
            <button className="secondary" onClick={logout} disabled={signingOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button>
          </div>
        </div>
        {navigation.length > 0 && <nav className="container navigation" aria-label="Main navigation">
          {navigation.map(({ path, name }) => <a key={path} href={`#${path}`}
            aria-current={active === path || (path === '/booking' && bookingRoute) ? 'page' : undefined}>{name}</a>)}
        </nav>}
      </header>
      <main className="container workspace" key={active}>
        {sessionError && <p className="notice error" role="alert">{sessionError}</p>}
        {content()}
      </main>
    </>
  );
}
