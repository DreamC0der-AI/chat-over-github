import { createRoot } from 'react-dom/client';
import { App } from './App';
import { initTheme } from './lib/prefs';
import { initInstall } from './lib/install';
import { Overlays } from './ui';
import './styles.css';

initTheme();
initInstall();
createRoot(document.getElementById('root')!).render(<><App /><Overlays /></>);
