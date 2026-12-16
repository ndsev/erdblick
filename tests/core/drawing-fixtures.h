#pragma once

#include <cmath>
#include <nlohmann/json.hpp>
#include "erdblick/geo/point-conversion.h"

namespace erdblick::test
{
/** Meter-exact fixture coordinates; drawing documents themselves have no working plane. */
struct DrawingFrame
{
    glm::dvec3 origin, u, v;

    /** Construct east/north axes at a geographic fixture origin. */
    static DrawingFrame horizontal(glm::dvec3 origin)
    {
        auto lon = glm::radians(origin.x), lat = glm::radians(origin.y);
        return {origin, {-std::sin(lon), std::cos(lon), 0},
            {-std::sin(lat) * std::cos(lon), -std::sin(lat) * std::sin(lon), std::cos(lat)}};
    }

    /** Convert a fixture's two local offsets to an explicit geographic XYZ position. */
    nlohmann::json global(double x, double y) const
    {
        auto p = cartesianToWgs<glm::dvec3>(
            wgsToCartesian<glm::dvec3>({origin.x, origin.y, origin.z}) + x * u + y * v);
        return nlohmann::json::array({p.x, p.y, p.z});
    }

    /** Express an evaluated geographic result in the fixture's orthonormal frame. */
    glm::dvec3 local(nlohmann::json const& p) const
    {
        auto delta = wgsToCartesian<glm::dvec3>({p[0].get<double>(), p[1].get<double>(), p[2].get<double>()})
            - wgsToCartesian<glm::dvec3>({origin.x, origin.y, origin.z});
        return {glm::dot(delta, u), glm::dot(delta, v), glm::dot(delta, glm::cross(u, v))};
    }
};
}
