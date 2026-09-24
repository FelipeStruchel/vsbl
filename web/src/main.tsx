// web/src/main.tsx
import { createRoot } from "react-dom/client";
import "./app.css";
import { App } from "./app/App.js";

const root = document.getElementById("app");
if (!root) throw new Error("#app not found");
createRoot(root).render(<App />);
