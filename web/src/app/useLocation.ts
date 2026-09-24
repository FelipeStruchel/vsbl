// web/src/app/useLocation.ts
import { useCallback, useEffect, useState } from "react";

export interface LocationApi {
  pathname: string;
  /** A hash fragment, not a query string: fragments are never sent to the
   * server (never in access logs) and are stripped from the Referer header
   * on any cross-origin request -- a query-string password would leak
   * through both (matches the original web/src/main.ts's go()). */
  navigate: (path: string, password?: string) => void;
}

export function useLocation(): LocationApi {
  const [pathname, setPathname] = useState(location.pathname);

  useEffect(() => {
    const onPopState = () => setPathname(location.pathname);
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  const navigate = useCallback((path: string, password?: string) => {
    const url = password ? `${path}#pwd=${encodeURIComponent(password)}` : path;
    history.pushState(null, "", url);
    setPathname(path);
  }, []);

  return { pathname, navigate };
}
