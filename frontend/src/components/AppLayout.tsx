import { useEffect, useRef, type ReactNode } from 'react';
import { Icon, type IconName } from './Icon';

export type NavigationItem = { path: string; name: string; icon: IconName };

export function Brand() {
  return <><span className="brand-mark"><Icon name="brand" /></span><span>Heron Referrals</span></>;
}

export function AppLayout({ groups, current, userName, role, signingOut, onSignOut, children }: {
  groups: { title: string; items: NavigationItem[] }[];
  current?: NavigationItem;
  userName: string;
  role: string;
  signingOut: boolean;
  onSignOut: () => void;
  children: ReactNode;
}) {
  const initial = userName.trim().slice(0, 1).toUpperCase();
  const drawer = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const desktop = window.matchMedia('(min-width: 961px)');
    function closeOnDesktop() {
      if (desktop.matches) drawer.current?.close();
    }
    desktop.addEventListener('change', closeOnDesktop);
    return () => desktop.removeEventListener('change', closeOnDesktop);
  }, []);

  function sidebar(onNavigate?: () => void) {
    return <>
      <div className="sidebar-heading">
        <a className="brand" href="#/" onClick={onNavigate}><Brand /></a>
        {onNavigate && <button type="button" className="icon-button sidebar-close" aria-label="Close navigation" onClick={onNavigate}><Icon name="close" /></button>}
      </div>
      <nav className="navigation" aria-label={onNavigate ? 'Mobile navigation' : 'Main navigation'}>
        {groups.map(({ title, items }) => items.length > 0 && <div className="nav-group" key={title}>
          <p className="nav-label">{title}</p>
          {items.map((item) => <a key={item.path} href={`#${item.path}`} onClick={onNavigate}
            aria-current={current?.path === item.path ? 'page' : undefined}>
            <Icon name={item.icon} /><span>{item.name}</span>
          </a>)}
        </div>)}
      </nav>
      <div className="account">
        <div className="account-identity">
          <span className="avatar" aria-hidden="true">{initial}</span>
          <div><strong>{userName}</strong><span>{role}</span></div>
        </div>
        <button className="sidebar-signout" onClick={onSignOut} disabled={signingOut}>
          <Icon name="logout" />{signingOut ? 'Signing out…' : 'Sign out'}
        </button>
      </div>
    </>;
  }

  return <div className="app-shell">
    <a className="skip-link button" href="#main-content" onClick={(event) => {
      event.preventDefault();
      document.getElementById('main-content')?.focus();
    }}>Skip to main content</a>
    <aside className="sidebar desktop-sidebar">{sidebar()}</aside>
    <dialog id="mobile-navigation" className="sidebar mobile-sidebar" ref={drawer} aria-label="Navigation menu"
      onClick={(event) => { if (event.target === event.currentTarget) drawer.current?.close(); }}>
      <div className="drawer-content">{sidebar(() => drawer.current?.close())}</div>
    </dialog>
    <div className="app-body">
      <header className="app-header">
        <div className="container header-inner">
          <button type="button" className="secondary icon-button menu-trigger" aria-label="Open navigation" aria-haspopup="dialog" aria-controls="mobile-navigation"
            onClick={() => drawer.current?.showModal()}><Icon name="menu" /></button>
          <div className="header-location">
            <span>Heron Referrals</span>
            {current && <><span className="header-separator" aria-hidden="true">/</span><strong>{current.name}</strong></>}
          </div>
          <div className="header-account">
            <span className="avatar" aria-hidden="true">{initial}</span>
            <span>{userName}</span>
          </div>
        </div>
      </header>
      {children}
    </div>
  </div>;
}
