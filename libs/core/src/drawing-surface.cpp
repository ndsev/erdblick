#include "drawing-surface.h"
#include "geo/point-conversion.h"
#include <mapbox/earcut.hpp>
#include <ndsmath/polygonarea.h>
#include <algorithm>
#include <cmath>
#include <functional>
#include <limits>
#include <set>

namespace erdblick
{
namespace
{
using Json = nlohmann::json;
using Vec = glm::dvec3;
constexpr size_t MaxSamples = 8192;
constexpr size_t MaxMeshPoints = 300000;
constexpr double MercatorLimit = 85.0511287798066;
constexpr double Tolerance = .02;
Vec position(Json const& p)
{
    return {p.at(0), p.at(1), p.at(2)};
}
Vec cart(Vec p)
{
    return wgsToCartesian<Vec>({p.x, p.y, p.z});
}
Vec unwrap(Vec p, double longitude)
{
    while (p.x - longitude > 180)
        p.x -= 360;
    while (p.x - longitude < -180)
        p.x += 360;
    return p;
}
double projectionDeviation(Vec a, Vec b)
{
    auto wa = cartesianToWgs<Vec>(a), wb = unwrap(cartesianToWgs<Vec>(b), wa.x);
    auto latitude = glm::degrees(std::atan(std::sinh(
        (std::asinh(std::tan(glm::radians(wa.y))) + std::asinh(std::tan(glm::radians(wb.y)))) *
        .5)));
    return glm::length(cart({(wa.x + wb.x) * .5, latitude, (wa.z + wb.z) * .5}) - (a + b) * .5);
}
/** A metric physical frame is independent of map projection and camera orientation. */
std::pair<Vec, Vec> axes(Vec normal)
{
    auto axis = std::abs(normal.x) <= std::abs(normal.y) &&
            std::abs(normal.x) <= std::abs(normal.z) ?
        Vec{1, 0, 0} :
        std::abs(normal.y) <= std::abs(normal.z) ?
        Vec{0, 1, 0} :
        Vec{0, 0, 1};
    auto u = glm::normalize(glm::cross(axis, normal));
    return {u, glm::cross(normal, u)};
}
}  // namespace

Json drawingSurface(Json const& polygons)
{
    Json result = {
        {"version", 1},
        {"algorithm", "newell-earcut-1"},
        {"samplingVersion", 1},
        {"toleranceMeters", Tolerance},
        {"points", Json::array()},
        {"triangles", Json::array()},
        {"rings", Json::array()},
        {"polygons", Json::array()},
        {"reason", ""}};
    auto unavailable = [&](char const* reason)
    {
        result["triangles"] = Json::array();
        result["reason"] = reason;
        return result;
    };
    size_t count = 0;
    for (auto const& polygon : polygons)
        for (auto const& ring : polygon)
            count += ring.size();
    if (count > MaxSamples)
        return unavailable("surface_sample_limit");
    if (polygons.empty())
        return unavailable("not_polygon");
    for (auto const& polygon : polygons) {
        if (polygon.empty() || polygon[0].size() < 4)
            return unavailable("incomplete_ring");
        if (polygon[0][0].size() != 3)
            return unavailable("missing_height");
        std::vector<std::vector<Vec>> physical;
        auto origin = cart(position(polygon[0][0]));
        size_t firstIndex = result["points"].size();
        result["polygons"].push_back(result["rings"].size());
        for (auto const& ring : polygon) {
            if (ring.size() < 4 || ring.front() != ring.back())
                return unavailable("incomplete_ring");
            auto& points = physical.emplace_back();
            result["rings"].push_back(result["points"].size());
            for (size_t i = 0; i + 1 < ring.size(); ++i) {
                if (ring[i].size() != 3)
                    return unavailable("missing_height");
                auto p = cart(position(ring[i])) - origin;
                if (!std::isfinite(glm::length(p)))
                    return unavailable("invalid_position");
                if (glm::length(p) > 100000)
                    return unavailable("surface_extent_limit");
                points.push_back(p);
                result["points"].push_back(ring[i]);
            }
        }
        // Newell's area-weighted normal is deterministic for the complete outer boundary.
        // No physical point is projected or flattened by this support frame.
        Vec normal{};
        auto const& outer = physical.front();
        for (size_t i = 0; i < outer.size(); ++i)
            normal += glm::cross(outer[i], outer[(i + 1) % outer.size()]);
        if (glm::length(normal) < 1e-8)
            return unavailable("degenerate_surface");
        normal = glm::normalize(normal);
        auto [u, v] = axes(normal);
        std::vector<ndsmath::PlanarRing> rings;
        std::vector<std::vector<std::array<double, 2>>> projected;
        for (auto const& points : physical) {
            auto& ring = rings.emplace_back();
            auto& flat = projected.emplace_back();
            for (auto p : points) {
                auto x = glm::dot(p, u), y = glm::dot(p, v);
                ring.push_back({x, y});
                flat.push_back({x, y});
            }
        }
        if (!ndsmath::validPolygonArea(rings.front(), {rings.begin() + 1, rings.end()}))
            return unavailable("ambiguous_surface_projection");
        auto indices = mapbox::earcut<uint32_t>(projected);
        if (indices.empty() || indices.size() % 3)
            return unavailable("surface_triangulation_failed");
        // Validate triangulated coverage in the support plane after Earcut succeeds.
        std::vector<std::array<double, 2>> flat;
        for (auto const& ring : projected)
            flat.insert(flat.end(), ring.begin(), ring.end());
        double expected = 0, actual = 0;
        for (size_t r = 0; r < projected.size(); ++r) {
            double area = 0;
            auto const& ring = projected[r];
            for (size_t i = 0; i < ring.size(); ++i) {
                auto a = ring[i], b = ring[(i + 1) % ring.size()];
                area += a[0] * b[1] - a[1] * b[0];
            }
            expected += (r ? -1 : 1) * std::abs(area) * .5;
        }
        for (size_t i = 0; i < indices.size(); i += 3) {
            auto a = flat[indices[i]], b = flat[indices[i + 1]], c = flat[indices[i + 2]];
            auto twice = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
            if (std::abs(twice) < 1e-14)
                continue;
            actual += std::abs(twice) * .5;
            for (size_t j = 0; j < 3; ++j)
                result["triangles"].push_back(firstIndex + indices[i + j]);
        }
        if (expected <= 1e-8 || std::abs(actual - expected) > std::max(1e-6, expected * 1e-8))
            return unavailable("surface_triangulation_failed");
    }
    return result;
}

Json drawingSurfaceArea(Json const& surface)
{
    if (!surface.is_object() || surface.value("reason", "") != "")
        return nullptr;
    double area = 0;
    auto const &points = surface.at("points"), indices = surface.at("triangles");
    for (size_t i = 0; i < indices.size(); i += 3) {
        auto a = cart(position(points.at(indices[i].get<size_t>()))),
             b = cart(position(points.at(indices[i + 1].get<size_t>()))),
             c = cart(position(points.at(indices[i + 2].get<size_t>())));
        area += glm::length(glm::cross(b - a, c - a)) * .5;
    }
    return area;
}

std::vector<mapget::Point> drawingSurfaceMesh(Json const& surface)
{
    std::vector<mapget::Point> result;
    if (!surface.is_object() || surface.value("reason", "") != "")
        return result;
    auto const &points = surface.at("points"), indices = surface.at("triangles");
    bool limited = false;
    // Bound the physical error from linear interpolation in Mercator space. Splitting
    // an ECEF triangle preserves its physical surface and area, including its diagonal.
    std::function<void(Vec, Vec, Vec, size_t)> append = [&](Vec a, Vec b, Vec c, size_t depth)
    {
        if (limited)
            return;
        if (result.size() + 3 > MaxMeshPoints) {
            limited = true;
            return;
        }
        auto wa = cartesianToWgs<Vec>(a), wb = cartesianToWgs<Vec>(b), wc = cartesianToWgs<Vec>(c);
        if (std::max({std::abs(wa.y), std::abs(wb.y), std::abs(wc.y)}) > MercatorLimit) {
            limited = true;
            return;
        }
        if (std::max(
                {projectionDeviation(a, b), projectionDeviation(b, c), projectionDeviation(c, a)}) >
            Tolerance)
        {
            if (depth >= 14) {
                limited = true;
                return;
            }
            auto ab = (a + b) * .5, bc = (b + c) * .5, ca = (c + a) * .5;
            append(a, ab, ca, depth + 1);
            append(ab, b, bc, depth + 1);
            append(ca, bc, c, depth + 1);
            append(ab, bc, ca, depth + 1);
            return;
        }
        // Keep a triangle in one longitude world. Mapget accepts unwrapped native
        // presentation positions; the exported GeoJSON boundary remains normalized.
        auto originLongitude = points.front()[0].get<double>();
        while (wa.x - originLongitude > 180)
            wa.x -= 360;
        while (wa.x - originLongitude < -180)
            wa.x += 360;
        while (wb.x - wa.x > 180)
            wb.x -= 360;
        while (wb.x - wa.x < -180)
            wb.x += 360;
        while (wc.x - wa.x > 180)
            wc.x -= 360;
        while (wc.x - wa.x < -180)
            wc.x += 360;
        for (auto p : {wa, wb, wc})
            result.push_back({p.x, p.y, p.z});
    };
    for (size_t i = 0; i < indices.size(); i += 3)
        append(
            cart(position(points.at(indices[i].get<size_t>()))),
            cart(position(points.at(indices[i + 1].get<size_t>()))),
            cart(position(points.at(indices[i + 2].get<size_t>()))),
            0);
    if (limited)
        result.clear();
    return result;
}

std::vector<std::vector<mapget::Point>> drawingSurfaceEdges(Json const& surface)
{
    std::vector<std::vector<mapget::Point>> result;
    if (!surface.is_object() || surface.value("reason", "") != "")
        return result;
    auto const &points = surface.at("points"), indices = surface.at("triangles");
    std::set<std::pair<size_t, size_t>> edges;
    for (size_t t = 0; t < indices.size(); t += 3)
        for (size_t corner = 0; corner < 3; ++corner) {
            size_t a = indices[t + corner], b = indices[t + (corner + 1) % 3];
            edges.emplace(std::min(a, b), std::max(a, b));
        }
    size_t count = 0;
    bool limited = false;
    for (auto [first, last] : edges) {
        auto& line = result.emplace_back();
        auto longitude = points.front()[0].get<double>();
        auto emit = [&](Vec p)
        {
            auto w = unwrap(cartesianToWgs<Vec>(p), longitude);
            if (++count > MaxMeshPoints || std::abs(w.y) > MercatorLimit) {
                limited = true;
                return;
            }
            line.push_back({w.x, w.y, w.z});
        };
        std::function<void(Vec, Vec, size_t)> append = [&](Vec a, Vec b, size_t depth)
        {
            if (limited)
                return;
            if (projectionDeviation(a, b) > Tolerance) {
                if (depth >= 14) {
                    limited = true;
                    return;
                }
                auto middle = (a + b) * .5;
                append(a, middle, depth + 1);
                append(middle, b, depth + 1);
            }
            else
                emit(b);
        };
        auto a = cart(position(points[first])), b = cart(position(points[last]));
        emit(a);
        append(a, b, 0);
        if (limited) {
            result.clear();
            break;
        }
    }
    return result;
}

Json drawingSurfaceOutline(Json geometry)
{
    if (geometry.is_null())
        return geometry;
    auto type = geometry.value("type", "");
    if (type == "Polygon" || type == "MultiPolygon") {
        Json lines = Json::array();
        auto add = [&](Json const& polygon)
        {
            for (auto const& ring : polygon)
                lines.push_back({{"type", "LineString"}, {"coordinates", ring}});
        };
        if (type == "Polygon")
            add(geometry["coordinates"]);
        else
            for (auto const& polygon : geometry["coordinates"])
                add(polygon);
        return lines.size() == 1 ?
            lines[0] :
            Json{{"type", "GeometryCollection"}, {"geometries", lines}};
    }
    if (type == "GeometryCollection")
        for (auto& part : geometry["geometries"])
            part = drawingSurfaceOutline(std::move(part));
    return geometry;
}
}  // namespace erdblick
