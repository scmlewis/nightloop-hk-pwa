declare namespace GeoJSON {
  type Position = [number, number] | [number, number, number];

  interface Point {
    type: 'Point';
    coordinates: Position;
  }

  interface LineString {
    type: 'LineString';
    coordinates: Position[];
  }

  type Geometry = Point | LineString;

  interface Feature<G extends Geometry = Geometry, P = Record<string, unknown>> {
    type: 'Feature';
    geometry: G;
    properties: P;
  }

  interface FeatureCollection<G extends Geometry = Geometry, P = Record<string, unknown>> {
    type: 'FeatureCollection';
    features: Feature<G, P>[];
  }
}
