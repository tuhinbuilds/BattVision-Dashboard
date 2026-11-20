/** Starts the telemetry controller once for the lifetime of the app. State lives in the stores. */
import React, { useEffect } from 'react';
import { startTelemetryController } from './telemetryController';

export const TelemetryProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  useEffect(() => {
    const controller = startTelemetryController();
    return () => controller.stop();
  }, []);
  return <>{children}</>;
};
