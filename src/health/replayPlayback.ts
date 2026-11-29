export const REPLAY_SPEEDS = [1, 5, 20] as const;
export type ReplaySpeed = typeof REPLAY_SPEEDS[number];

type Playback = { index: number; playing: boolean; speed: ReplaySpeed };
type Action =
  | { type: 'tick'; count: number }
  | { type: 'toggle' }
  | { type: 'restart' }
  | { type: 'seek'; index: number }
  | { type: 'speed'; speed: ReplaySpeed };

export const INITIAL_REPLAY: Playback = { index: 0, playing: true, speed: 20 };

export function replayInterval(speed: ReplaySpeed) {
  return 2000 / speed;
}

export function replayPlayback(state: Playback, action: Action): Playback {
  switch (action.type) {
    case 'tick':
      return state.playing && action.count > 0 ? { ...state, index: (state.index + 1) % action.count } : state;
    case 'toggle':
      return { ...state, playing: !state.playing };
    case 'restart':
      return { ...state, index: 0, playing: true };
    case 'seek':
      return { ...state, index: action.index, playing: false };
    case 'speed':
      return { ...state, speed: action.speed };
  }
}
