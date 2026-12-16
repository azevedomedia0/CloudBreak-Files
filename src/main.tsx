import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { ErrorBoundary } from './components/boundaries/ErrorBoundary';
import { installGlobalErrorLogging } from './utils/logger';
import './fonts';
import './index.css';
import { MotionPreferences } from './a11y/MotionPreferences';

installGlobalErrorLogging();

createRoot(document.getElementById('root')!).render(
  <MotionPreferences>
    <ErrorBoundary name="CloudBreak Files" variant="app">
      <App />
    </ErrorBoundary>
  </MotionPreferences>,
);

// Development builds only: the in-app self-test (see src/selftest.ts). Stripped from release bundles.
if (import.meta.env.DEV) {
  void import('./selftest').then(m => m.maybeRunSelfTest());
}
