import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initTheme } from './lib/prefs';
import { initInstall } from './lib/install';
import { initOffline } from './lib/offline';
import { Overlays } from './ui';
import { initLang, useLang } from './i18n';
import './styles.css';

initTheme();
initLang();
initInstall();
initOffline();
/** Every screen re-renders in the new language when it changes; nothing restarts. */
function Root() {
  useLang();
  return <><App /><Overlays /></>;
}

createRoot(document.getElementById('root')!).render(<Root />);
