import { createRoot } from "react-dom/client";
import { App } from "./App";
import "./styles.css";
// The skins, after styles.css because they override it: each theme declares tokens, skins.css applies them.
import "./themes/matrix.css";
import "./themes/skins.css";
import { initTheme } from "./theme";

initTheme();
createRoot(document.getElementById("root")!).render(<App />);
