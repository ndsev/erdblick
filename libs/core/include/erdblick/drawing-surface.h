#pragma once

#include <nlohmann/json.hpp>
#include "mapget/model/point.h"
#include <vector>

namespace erdblick
{
/** One deterministic physical surface, before projection or longitude clipping. */
nlohmann::json drawingSurface(nlohmann::json const& polygons);
/** Physical area of the accepted triangle connectivity; unavailable is null. */
nlohmann::json drawingSurfaceArea(nlohmann::json const& surface);
/** Projection-bounded triangles derived from the accepted physical mesh. */
std::vector<mapget::Point> drawingSurfaceMesh(nlohmann::json const& surface);
/** Unique accepted triangle edges, refined on the same physical surface for display. */
std::vector<std::vector<mapget::Point>> drawingSurfaceEdges(nlohmann::json const& surface);
/** Keep a surface's boundary visible without asking the renderer to triangulate it again. */
nlohmann::json drawingSurfaceOutline(nlohmann::json geometry);
}
