import { merge } from "topojson-client";

// Plain longitude/latitude geometry. Natural Earth cuts shapes at the date line, so no region
// crosses it and flat math is enough.

export function ringsOf(geometry) {
  return geometry.type === "Polygon" ? geometry.coordinates : geometry.coordinates.flat();
}

// The outline of a country: its regions joined, without the borders between them.
export function outlineOf(topology, countryId) {
  return merge(topology, topology.objects.regions.geometries.filter((shape) => shape.properties.countryId === countryId));
}

const boxes = new WeakMap();

function boxOf(place) {
  let box = boxes.get(place);
  if (!box) {
    box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const ring of ringsOf(place.geometry)) {
      for (const [lng, lat] of ring) {
        box = [Math.min(box[0], lng), Math.min(box[1], lat), Math.max(box[2], lng), Math.max(box[3], lat)];
      }
    }
    boxes.set(place, box);
  }
  return box;
}

// Even-odd rule over all rings: holes cancel out, separate islands add up.
function contains(geometry, lng, lat) {
  let inside = false;
  for (const ring of ringsOf(geometry)) {
    for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
      const [x1, y1] = ring[index];
      const [x2, y2] = ring[previous];
      if (y1 > lat !== y2 > lat && lng < ((x2 - x1) * (lat - y1)) / (y2 - y1) + x1) inside = !inside;
    }
  }
  return inside;
}

export function findRegion(regions, lng, lat) {
  return regions.find((place) => {
    const [west, south, east, north] = boxOf(place);
    return lng >= west && lng <= east && lat >= south && lat <= north && contains(place.geometry, lng, lat);
  }) ?? null;
}
