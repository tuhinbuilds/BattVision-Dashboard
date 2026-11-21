import { BrowserRouter } from 'react-router';
import { TelemetryProvider } from './services/dataService';
import { Shell } from './shell/Shell';

export default function App() {
  return (
    <BrowserRouter>
      <TelemetryProvider>
        <Shell />
      </TelemetryProvider>
    </BrowserRouter>
  );
}
