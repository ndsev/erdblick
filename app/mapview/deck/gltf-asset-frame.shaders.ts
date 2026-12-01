/** WGS84 positioning for attachments whose original GLB has a local tangent frame. */
const WGS84_A = 6378137;
const WGS84_F = 1 / 298.257223563;
const WGS84_E2 = WGS84_F * (2 - WGS84_F);

/** The GPU needs the anchor latitude and prime-vertical radius once per attachment.
 * A zero unit selects the existing tile-relative rendering path. */
export function gltfFrameUniform(latitude: number, metersPerUnit: number | null): [number, number, number, number] {
    const phi = latitude * Math.PI / 180;
    const sin = Math.sin(phi);
    return [sin, Math.cos(phi), WGS84_A / Math.sqrt(1 - WGS84_E2 * sin * sin), metersPerUnit ?? 0];
}

/** Convert tangent metres to longitude/latitude offsets and absolute ellipsoidal height.
 * Work relative to the anchor so a small building keeps its precision several kilometres
 * from the GLB origin. An Earth-sized ECEF position alone loses decimetres in float32. */
export const gltfFrameGLSL = `
// Asset X points east, Y up and Z south. Positions and normals use the same basis.
vec3 gltf_eastNorthUp(vec3 assetVector) {
  return vec3(assetVector.x, -assetVector.z, assetVector.y);
}

vec3 gltf_placedNormal(mat3 basis, vec3 normal) {
  // A normal must remain perpendicular to the surface after a non-uniform scale.
  if (determinant(basis) != 0.0) return gltf_eastNorthUp(transpose(inverse(basis)) * normal);
  return gltf_eastNorthUp(basis * normal);
}

vec3 gltf_geodetic(vec3 enu, vec4 frame, float anchorHeight) {
  const float e2 = ${WGS84_E2};
  float s = frame.x, c = frame.y, N = frame.z;
  float east = enu.x, north = enu.y, up = enu.z;

  // Rotate into the vertex's longitude meridian. Compute hypot(radial,east)-radial
  // without subtracting two nearly equal Earth-sized numbers.
  float radial = (N + anchorHeight + up) * c - north * s;
  float radius = length(vec2(radial, east));
  float deltaLon = radius == 0.0 ? 0.0 : atan(east, radial);
  float across = radial > 0.0 ? east * east / (radius + radial) : radius - radial;
  north -= s * across;
  up += c * across;

  // Latitude is the direction of the ellipsoid normal. Start at the meridian's
  // local centre of curvature, then refine using the WGS84 eccentricity.
  float q0 = sqrt(1.0 - e2 * s * s);
  float M = N * (1.0 - e2) / (q0 * q0);
  float deltaLat = atan(north, M + anchorHeight + up);
  for (int i = 0; i < 2; ++i) {
    float halfSin = sin(0.5 * deltaLat);
    float ds = c * sin(deltaLat) - 2.0 * s * halfSin * halfSin;
    float sinLat = s + ds;
    float q = sqrt(1.0 - e2 * sinLat * sinLat);
    // e² times the change in N*sin(latitude), factored to retain small offsets.
    float correction = e2 * (N * q0 / q) * ds * (1.0 + e2 * s * (s + sinLat) / (q0 * (q0 + q)));
    deltaLat = atan(north + c * correction, N + anchorHeight + up + s * correction);
  }

  // Project the position on its new normal. The two ellipsoid tangent planes
  // differ by the sag below, evaluated without subtracting their absolute radii.
  float sd = sin(deltaLat), cd = cos(deltaLat);
  float sinLat = s * cd + c * sd;
  float q = sqrt(1.0 - e2 * sinLat * sinLat);
  float sag = N * (1.0 - e2) * sd * sd / (q0 * q + cd - e2 * s * sinLat);
  float height = (anchorHeight + up) * cd + north * sd - sag;
  return vec3(degrees(deltaLon), degrees(deltaLat), height);
}
`;
