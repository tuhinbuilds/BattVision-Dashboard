import './dev/renderProbe';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/fonts';
import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/primitives.css';
import './styles/pages.css';
import './styles/overview.css';
import './styles/live.css';
import './styles/history.css';
import './styles/health.css';
import './styles/alerts.css';
import './styles/system.css';
import './styles/print.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
