import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import { captureTokenFromUrl } from "./lib/api";
import { App } from "./App";

captureTokenFromUrl();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
