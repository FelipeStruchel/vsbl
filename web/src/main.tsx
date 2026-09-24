// web/src/main.tsx
import { createRoot } from "react-dom/client";
import "./app.css";
import { createStore } from "./state/store.js";
import { createSession } from "./services/session.js";
import { resolveClientId } from "./client-id.js";
import { App } from "./app/App.js";

const store = createStore();
const session = createSession(store, resolveClientId());

const root = document.getElementById("app");
if (!root) throw new Error("#app not found");
createRoot(root).render(<App store={store} session={session} />);
