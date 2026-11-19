/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
  /** 'HARDWARE' for the Pi bundle; anything else starts in DEMO. */
  readonly VITE_DEFAULT_MODE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
