// web/src/app/App.tsx
import type { JSX } from "react";
import { useLocation } from "./useLocation.js";
import { parseRoom, genSlug } from "../ice.js";
import { Landing } from "../views/Landing.js";
import { Room } from "./Room.js";
import type { Store } from "../state/store.js";
import type { SessionApi } from "../services/session.js";

export function App({ store, session }: { store: Store; session: SessionApi }): JSX.Element {
  const { pathname, navigate } = useLocation();
  const slug = parseRoom(pathname);

  if (!slug) {
    return (
      <Landing
        onCreate={(password) => navigate(`/room/${genSlug()}`, password)}
        onJoin={(s) => navigate(`/room/${s}`)}
      />
    );
  }
  return <Room store={store} session={session} slug={slug} />;
}
