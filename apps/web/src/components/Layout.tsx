import { useEffect, useRef, useState } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';

import { useStore } from '../lib/store';

function useOnline(): boolean {
  const [online, setOnline] = useState(() => navigator.onLine);
  useEffect(() => {
    const update = () => {
      setOnline(navigator.onLine);
    };
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, []);
  return online;
}

export function Layout() {
  const { itemCount } = useStore();
  const location = useLocation();
  const main = useRef<HTMLElement>(null);
  const online = useOnline();
  const lastPath = useRef(location.pathname);

  // On navigation, move focus to the new page's heading so screen readers announce it. Not on
  // the first load (keyboard users start at the skip link). Comparing paths rather than a
  // "first render" flag keeps this correct when StrictMode runs the effect twice.
  useEffect(() => {
    if (lastPath.current === location.pathname) return;
    lastPath.current = location.pathname;
    main.current?.querySelector<HTMLElement>('h1')?.focus();
  }, [location.pathname]);

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="site-header">
        <div className="container header-inner">
          <NavLink to="/" className="brand">
            Fena Store
          </NavLink>
          <nav aria-label="Main">
            <NavLink to="/" end>
              Catalogue
            </NavLink>
            <NavLink to="/basket">
              Basket
              {itemCount > 0 && (
                <span className="count" aria-label={`${String(itemCount)} items`}>
                  {itemCount}
                </span>
              )}
            </NavLink>
            <NavLink to="/orders">My orders</NavLink>
          </nav>
        </div>
      </header>
      {!online && (
        <div className="offline" role="status">
          You are offline. Changes will not be sent until your connection returns.
        </div>
      )}
      <main id="main" ref={main} className="container">
        <Outlet />
      </main>
    </>
  );
}
