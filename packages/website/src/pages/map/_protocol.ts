export type Position = [lng: number, lat: number];

export type MapMarker = {
  name?: string;
  description?: string;
  query?: string;
  coordinates?: Position;
};

export type MapRoute = {
  name?: string;
  mode?: 'walking' | 'driving' | 'transit';
  stops?: (string | Position)[];
  track?: Position[];
};

export type MapData = {
  title?: string;
  region?: string;
  markers?: MapMarker[];
  routes?: MapRoute[];
};

export type MapParentMessage = {
  type: 'render';
  data: MapData;
  theme: 'light' | 'dark';
  lang: string;
  accent?: string;
};

export type ResolvedPlace = {
  name?: string;
  query?: string;
  coordinates: Position;
};

export type MapFrameMessage =
  | { type: 'ready' }
  | { type: 'loaded'; resolved?: ResolvedPlace[] }
  | { type: 'error'; message: string };
