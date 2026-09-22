import { createRoot } from "react-dom/client";
import "./app.css";
import { createStore } from "./state/store.js";
import { createSession } from "./services/session.js";
import { createCapture } from "./services/capture.js";
import { App } from "./app/App.js";
import { setupHarness } from "./harness/index.js";

const store = createStore();
const session = createSession(store);
const capture = createCapture(store);

setupHarness(store, session, capture);

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");
createRoot(root).render(<App store={store} session={session} capture={capture} />);
