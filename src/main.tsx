import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import './index.css'
import { ThemeProvider } from "next-themes"
import { TRPCProvider } from "@/providers/trpc"
import { LanguageProvider } from "@/i18n"
import App from './App.tsx'

// After an update of the server the pages have new names, and one that was not
// opened yet is no longer there: start again with the new version. Not when
// this happens right after starting, or it would go on for ever.
window.addEventListener("vite:preloadError", (event) => {
  if (performance.now() < 10_000) return;
  event.preventDefault();
  window.location.reload();
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {/* attribute="class" drives the `.dark` block index.css already defines.
        Default is the operating system's setting, which is what a control room
        on a wall panel and a laptop in daylight each want without being asked. */}
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="volttrade-theme">
      <BrowserRouter>
        <TRPCProvider>
          <LanguageProvider>
            <App />
          </LanguageProvider>
        </TRPCProvider>
      </BrowserRouter>
    </ThemeProvider>
  </StrictMode>,
)
