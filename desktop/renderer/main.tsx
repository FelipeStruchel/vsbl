import { createRoot } from "react-dom/client";
import "./app.css";
import { App } from "./app/App.js";

const root = document.getElementById("root");
if (!root) throw new Error("#root not found");
createRoot(root).render(<App />);
