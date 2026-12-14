#include <geodesic.h>
#include <ndsmath/polygonarea.h>
#include <algorithm>
#include <cmath>
#include <functional>
#include <numbers>
#include <stdexcept>
#include "drawing.h"
#include "drawing-surface.h"
#include "geo/point-conversion.h"

namespace erdblick
{
namespace
{
using Json = nlohmann::json;
using Vec = glm::dvec3;
constexpr size_t MaxVertices = 1000000;
constexpr double MercatorLimit = 85.0511287798066;
/** Reject malformed requests at the native boundary. */
void require(bool condition, char const* message)
{
    if (!condition)
        throw std::invalid_argument(message);
}
/** Share the immutable WGS84 ellipsoid across evaluations. */
geod_geodesic const& earth()
{
    static auto const value = []
    {
        geod_geodesic g;
        geod_init(&g, 6378137, 1 / 298.257223563);
        return g;
    }();
    return value;
}
/** Validate one lossless geographic position before geometric operations. */
Vec read(Json const& p)
{
    require(
        p.is_array() && (p.size() == 2 || p.size() == 3),
        "Drawing position needs longitude, latitude and optional height.");
    Vec v{p.at(0).get<double>(), p.at(1).get<double>(), p.size() == 3 ? p.at(2).get<double>() : 0};
    require(
        std::isfinite(v.x) && std::isfinite(v.y) && std::isfinite(v.z) && std::abs(v.x) <= 180 &&
            std::abs(v.y) <= 90,
        "Drawing coordinates must be finite WGS84 positions through ±90°.");
    return v;
}
/** Encode a position with an explicit height policy. */
Json array(Vec v)
{
    return Json::array({v.x, v.y, v.z});
}
/** Convert WGS84 ellipsoidal height to physical ECEF coordinates. */
Vec cart(Vec p)
{
    return wgsToCartesian<Vec>({p.x, p.y, p.z});
}
/** Convert physical ECEF coordinates to WGS84 and ellipsoidal height. */
Vec wgs(Vec p)
{
    return cartesianToWgs<Vec>(p);
}
/** Measure the shortest ellipsoidal span and optionally its initial bearing. */
double geodesic(Vec a, Vec b, double* azimuth = nullptr)
{
    double result;
    geod_inverse(&earth(), a.y, a.x, b.y, b.x, &result, azimuth, nullptr);
    return result;
}
/** Lift a shortest geodesic with linearly interpolated ellipsoidal height. */
Vec interpolate(Vec a, Vec b, double t)
{
    double azimuth;
    auto length = geodesic(a, b, &azimuth);
    require(length < 19990000, "An antipodal control span needs an additional anchor.");
    Vec result;
    geod_direct(&earth(), a.y, a.x, azimuth, length * t, &result.y, &result.x, nullptr);
    result.z = a.z + (b.z - a.z) * t;
    return result;
}
/** Sample position and cumulative physical chainage. */
struct Sample
{
    double t;
    Vec p;
    double chainage;
};
/** One evaluated part shared by export, metrics and decorations. */
struct Path
{
    std::vector<Sample> samples;
    std::vector<double> segments;
    std::vector<Json> angles;
    double length = 0;
};
/** Sampling is deterministic, independent of the view and display units. Quarter samples catch
 * symmetric cubics. */
/** Adaptively integrate and tessellate one segment with deterministic limits. */
void sample(
    std::function<Vec(double)> const& at,
    bool spatial,
    double start,
    Vec a,
    double end,
    Vec b,
    Path& output,
    size_t depth = 0)
{
    auto middle = (start + end) / 2;
    auto m = at(middle), q1 = at((start + middle) / 2), q3 = at((middle + end) / 2);
    auto length = [spatial](Vec p, Vec q)
    {
        return spatial ? glm::length(cart(p) - cart(q)) : geodesic(p, q);
    };
    auto ca = cart(a), cb = cart(b), cm = cart(m), cq1 = cart(q1), cq3 = cart(q3);
    auto chord = glm::length(cb - ca);
    auto deviation = glm::length(cm - (ca + cb) / 2.0);
    auto converged = [&](bool physical)
    {
        auto distance = [&](Vec p, Vec q)
        {
            return physical ? glm::length(p - q) : geodesic(p, q);
        };
        auto pa = physical ? ca : a, pb = physical ? cb : b, pm = physical ? cm : m,
             pq1 = physical ? cq1 : q1, pq3 = physical ? cq3 : q3;
        auto rough = distance(pa, pm) + distance(pm, pb);
        auto detailed = distance(pa, pq1) + distance(pq1, pm) + distance(pm, pq3) +
            distance(pq3, pb);
        return detailed - rough <= std::max(.00001, detailed * 1e-9);
    };
    bool split = chord > 1000 || deviation > 0.02 || !converged(true) || !converged(false);
    require(
        !split || depth < 24,
        "Drawing approximation limit reached; split this path into shorter spans.");
    if (split) {
        sample(at, spatial, start, a, middle, m, output, depth + 1);
        sample(at, spatial, middle, m, end, b, output, depth + 1);
    }
    else {
        for (auto [t, p] : std::array<std::pair<double, Vec>, 4>{
                 {{(start + middle) / 2, q1}, {middle, m}, {(middle + end) / 2, q3}, {end, b}}})
        {
            require(
                output.samples.size() < MaxVertices,
                "Drawing exceeds the deterministic sampling budget.");
            output.length += length(output.samples.back().p, p);
            output.samples.push_back({t, p, output.length});
        }
    }
}
/** Interpolate markers on evaluated paths; ordinary GeoJSON retains coordinate-linear segments. */
Vec atChainage(Path const& path, double target, bool ordinary = false)
{
    auto it = std::lower_bound(
        path.samples.begin(),
        path.samples.end(),
        target,
        [](auto const& p, double n) { return p.chainage < n; });
    if (it == path.samples.begin())
        return it->p;
    if (it == path.samples.end())
        return path.samples.back().p;
    auto const& a = *(it - 1);
    double d = it->chainage - a.chainage;
    if (d <= 0)
        return it->p;
    auto fraction = (target - a.chainage) / d;
    if (ordinary)
        return a.p * (1 - fraction) + it->p * fraction;
    return interpolate(a.p, it->p, fraction);
}
/** Split longitude wrapping for standard GeoJSON without crossing the map. */
Json pathGeometry(Json const& path)
{
    Json lines = Json::array(), current = Json::array();
    for (auto const& value : path) {
        auto p = read(value);
        if (!current.empty()) {
            auto a = read(current.back());
            if (std::abs(p.x - a.x) > 180) {
                auto edge = a.x > 0 ? 180.0 : -180.0, unwrapped = p.x + (edge > 0 ? 360 : -360),
                     t = (edge - a.x) / (unwrapped - a.x);
                auto b = Vec(edge, a.y + (p.y - a.y) * t, a.z + (p.z - a.z) * t);
                current.push_back(array(b));
                if (current.size() >= 2)
                    lines.push_back(current);
                b.x = -edge;
                current = Json::array({array(b)});
            }
        }
        current.push_back(value);
    }
    if (current.size() >= 2)
        lines.push_back(current);
    return lines.size() == 1 ?
        Json{{"type", "LineString"}, {"coordinates", lines[0]}} :
        Json{{"type", "MultiLineString"}, {"coordinates", lines}};
}
/** Center in a local longitude world. Choose an interior span when the centroid
 * falls in a hole or outside a concave outline. Interpolate Z on the same span. */
std::optional<Vec> polygonLabelCenter(std::vector<std::vector<Vec>> const& rings)
{
    if (rings.empty() || rings.front().size() < 4)
        return {};
    auto origin = rings.front().front();
    auto local = [origin](Vec p) {
        p -= origin;
        p.x = std::remainder(p.x, 360.);
        return p;
    };
    double area = 0;
    Vec sum{};
    for (auto const& ring : rings) {
        double weight = 0;
        Vec moment{};
        for (size_t i = 1; i < ring.size(); ++i) {
            auto a = local(ring[i-1]), b = local(ring[i]);
            double cross = a.x * b.y - a.y * b.x;
            weight += cross;
            moment += (a + b) * cross;
        }
        double sign = (&ring == &rings.front() ? 1. : -1.) * (weight < 0 ? -1. : 1.);
        area += sign * weight;
        sum += sign * moment;
    }
    if (area <= 0)
        return {};
    Vec center = sum / (3. * area);
    std::vector<Vec> hits;
    for (auto const& ring : rings)
        for (size_t i = 1; i < ring.size(); ++i) {
            auto a = local(ring[i-1]), b = local(ring[i]);
            if ((a.y > center.y) != (b.y > center.y))
                hits.push_back(a + (b-a) * ((center.y-a.y)/(b.y-a.y)));
        }
    std::ranges::sort(hits, {}, [](Vec p) { return p.x; });
    double widest = 0;
    std::optional<Vec> result;
    for (size_t i = 1; i < hits.size(); i += 2) {
        auto a = hits[i-1], b = hits[i];
        double width = b.x - a.x;
        if (width <= 0) continue;
        bool inside = a.x < center.x && center.x < b.x;
        if (!inside && width <= widest) continue;
        auto p = origin + a + (b-a) * (inside ? (center.x-a.x)/width : .5);
        p.x = std::remainder(p.x, 360.);
        result = p;
        if (inside) break;
        widest = width;
    }
    return result;
}

/** Reject self crossings using an azimuthal frame, including rings enclosing either pole. */
bool validArea(std::vector<std::vector<Vec>> const& rings, bool& limited, bool ordinary = false)
{
    if (rings.empty() || rings.front().size() < 4)
        return false;
    // The shared simple-ring predicate compares edge pairs. Keep one object read
    // bounded even when an imported polygon approaches the source vertex limit.
    size_t vertices = 0;
    for (auto const& ring : rings)
        vertices += ring.size();
    if (vertices > 8192) {
        limited = true;
        return false;
    }
    Vec centroid{};
    for (auto p : rings.front())
        centroid += cart({p.x, p.y, 0});
    if (glm::length(centroid) < 1)
        return false;
    Vec anchor = wgs(centroid / double(rings.front().size()));
    std::vector<ndsmath::PlanarRing> planar;
    for (auto const& ring : rings) {
        ndsmath::PlanarRing points;
        for (auto p : ring) {
            if (ordinary)
                points.push_back({p.x, p.y});
            else {
                double az;
                auto distance = geodesic(anchor, p, &az);
                points.push_back(
                    {distance * std::sin(glm::radians(az)), distance * std::cos(glm::radians(az))});
            }
        }
        planar.push_back(std::move(points));
    }
    if (planar.size() == 1) {
        auto const& ring = planar.front();
        auto a = ring.front();
        auto far = a;
        double squared = 0;
        for (auto b : ring) {
            auto d = (b.x - a.x) * (b.x - a.x) + (b.y - a.y) * (b.y - a.y);
            if (d > squared) {
                squared = d;
                far = b;
            }
        }
        if (squared < 1e-12)
            return true;
        bool collinear = true;
        for (auto b : ring)
            collinear &= std::abs((far.x - a.x) * (b.y - a.y) - (far.y - a.y) * (b.x - a.x)) <=
                1e-5 * std::sqrt(squared);
        if (collinear)
            return true;
    }
    return ndsmath::validPolygonArea(planar.front(), {planar.begin() + 1, planar.end()});
}
}  // namespace

/** Authoring boundaries share the same explicit XYZ convention as imported geometry. */
bool normalizeDrawingControls(Json& author)
{
    bool changed = false;
    auto position = [&](Json& p)
    {
        read(p);
        if (p.size() == 2) {
            p.push_back(0);
            changed = true;
        }
    };
    if (author.contains("points"))
        for (auto& p : author["points"])
            position(p);
    if (author.contains("curves"))
        for (auto& pair : author["curves"])
            for (auto& p : pair)
                position(p);
    // Authoring has unique logical vertices; only emitted GeoJSON repeats closure.
    if (author.value("kind", "") == "polygon" && author.contains("points")) {
        auto& points = author["points"];
        if (points.size() > 1 && points.front() == points.back()) {
            require(
                !author.value("curves", Json::object()).contains(std::to_string(points.size() - 1)),
                "A repeated closing vertex cannot own an additional curve.");
            points.erase(points.size() - 1);
            changed = true;
        }
    }
    return changed;
}

/** Only the current shape's segment slots survive; removed points release their samples. */
struct DrawingShapeCache
{
    struct Segment
    {
        Vec a{}, b{};
        Json control;
        std::shared_ptr<Path const> path;
        bool valid = false;
    };
    Json identity, acceptedKey;
    std::shared_ptr<Json const> accepted;
    std::vector<Segment> segments;
    struct Part
    {
        size_t begin, end;
        bool ordinary;
    };
    std::vector<Part> parts;
    mutable std::shared_ptr<Json const> markers;
    size_t used = 0, evaluated = 0, reused = 0;
};

DrawingShapeSession::DrawingShapeSession() : cache_(std::make_unique<DrawingShapeCache>()) {}
DrawingShapeSession::~DrawingShapeSession() = default;
DrawingShapeSession::DrawingShapeSession(DrawingShapeSession const& other)
    : cache_(std::make_unique<DrawingShapeCache>(*other.cache_))
{
}
nlohmann::json DrawingShapeSession::stats() const
{
    return {{"evaluatedSegments", cache_->evaluated}, {"reusedSegments", cache_->reused}};
}
void DrawingShapeSession::clear()
{
    *cache_ = DrawingShapeCache{};
}

double drawingPointDistance(
    double lon1,
    double lat1,
    double height1,
    double lon2,
    double lat2,
    double height2)
{
    return glm::length(cart({lon1, lat1, height1}) - cart({lon2, lat2, height2}));
}

/** Simplify only presentation in physical space. The hard budget is reported, never applied to
 * metrics. */
static std::vector<size_t>
previewSamples(std::vector<Sample> const& samples, double tolerance, bool& limited)
{
    if (samples.size() < 3) {
        std::vector<size_t> result;
        for (size_t i = 0; i < samples.size(); ++i)
            result.push_back(i);
        return result;
    }
    constexpr size_t budget = 4096;
    std::vector<Vec> positions;
    positions.reserve(samples.size());
    for (auto const& value : samples)
        positions.push_back(cart(value.p));
    std::vector<bool> keep(samples.size());
    keep.front() = keep.back() = true;
    std::vector<std::pair<size_t, size_t>> pending{{0, samples.size() - 1}};
    size_t count = 2, comparisons = 0;
    while (!pending.empty() && count < budget && comparisons < 4000000) {
        auto [first, last] = pending.back();
        pending.pop_back();
        auto a = positions[first], direction = positions[last] - a;
        auto denominator = glm::dot(direction, direction);
        double farthest = tolerance * tolerance;
        size_t selected = first;
        for (size_t i = first + 1; i < last; ++i) {
            if (comparisons == 4000000) {
                limited = true;
                break;
            }
            auto t = denominator > 0 ?
                std::clamp(glm::dot(positions[i] - a, direction) / denominator, 0.0, 1.0) :
                0.0;
            auto delta = positions[i] - a - direction * t;
            auto distance = glm::dot(delta, delta);
            if (distance > farthest) {
                farthest = distance;
                selected = i;
            }
            ++comparisons;
        }
        if (selected != first) {
            keep[selected] = true;
            ++count;
            pending.emplace_back(first, selected);
            pending.emplace_back(selected, last);
        }
    }
    limited |= !pending.empty();
    std::vector<size_t> result;
    result.reserve(count);
    for (size_t i = 0; i < keep.size(); ++i)
        if (keep[i])
            result.push_back(i);
    return result;
}

/** One evaluator for authored shapes, metrics, ticks and transient labels. */
static nlohmann::json evaluateShape(
    nlohmann::json author,
    nlohmann::json const& ordinary,
    DrawingShapeCache* cache,
    double tolerance,
    bool tailOnly,
    bool visible,
    std::string const& measurementBasis,
    bool preview = true)
{
    require(
        author.is_object() && author.value("version", 0) == 2,
        "Unsupported drawing authoring version.");
    require(
        !author.contains("space") && !author.contains("plane") && !author.contains("interpolation"),
        "Drawing coordinates are unconstrained XYZ; space, plane and interpolation fields are "
        "unsupported.");
    require(
        measurementBasis == "ground" || measurementBasis == "physical",
        "Unknown measurement basis.");
    bool spatial = measurementBasis == "physical";
    normalizeDrawingControls(author);
    auto kind = author.value("kind", "polyline");
    require(
        kind == "polyline" || kind == "polygon" || kind == "ellipse" || kind == "point" ||
            kind == "annotation" || kind == "ordinary",
        "Unknown drawing shape.");
    Json metrics = {
        {"lengthMeters", 0},
        {"areaSquareMeters", nullptr},
        {"perimeterMeters", 0},
        {"anglesDegrees", Json::array()}};
    Json labelValues = Json::array();
    Json markerPaths = Json::array(), sampledParts = Json::array(), geometry;
    auto display = author.value("measurements", Json::object());
    require(display.is_object(), "Measurements must be an object.");
    for (auto key :
         {"enabled",
          "distances",
          "angles",
          "area",
          "perimeter",
          "ground",
          "physical",
          "heightDelta",
          "total",
          "ticks"})
        if (display.contains(key))
            require(display[key].is_boolean(), "Measurement toggles must be boolean.");
    double interval = display.value("intervalMeters", 100.0);
    require(std::isfinite(interval) && interval > 0, "Marker interval must be positive meters.");
    auto marker = display.value("marker", "point");
    require(marker == "point" || marker == "tick", "Unknown marker style.");
    // Keep authored choices intact; the master controls only derived measurement presentation.
    if (!display.value("enabled", true))
        for (auto key : {"distances", "angles", "area", "perimeter", "ticks"})
            display[key] = false;
    double fontSize = author.value("fontSize", 13.0);
    require(
        std::isfinite(fontSize) && fontSize >= 8 && fontSize <= 48,
        "Annotation size must be 8–48 pixels.");
    Json parts = Json::array();
    bool authored = kind != "ordinary", closed = kind == "polygon" || kind == "ellipse";
    bool surfaceMode = spatial && (closed || kind == "ordinary");
    Json surfacePolygons = Json::array(), surface = nullptr;
    bool presentationLimited = false;
    std::optional<double> radiusMeters;
    if (cache) {
        auto identity = Json::array({spatial, authored});
        if (cache->identity != identity) {
            cache->segments.clear();
            cache->identity = std::move(identity);
        }
        cache->used = cache->evaluated = cache->reused = 0;
        cache->parts.clear();
        cache->markers.reset();
    }
    if (authored) {
        auto points = author.at("points");
        require(
            points.is_array() && !points.empty() &&
                points.size() <= (cache && preview ? 10001 : 10000),
            "An object needs 1–10,000 positions.");
        for (auto const& p : points) {
            read(p);
            require(p.size() == 3, "Drawing controls require XYZ positions.");
        }
        if (kind == "point" || kind == "annotation") {
            require(points.size() == 1, "A point or annotation needs one position.");
            geometry = {{"type", "Point"}, {"coordinates", points[0]}};
            if (kind == "annotation") {
                auto text = author.value("text", "");
                require(text.size() <= 4096, "Annotation is limited to 4096 UTF-8 bytes.");
            }
        }
        else {
            if (kind == "ellipse") {
                require(
                    points.size() == 2,
                    "Ellipse needs its center and a diagonal radius handle.");
                auto center = read(points[0]);
                double az;
                auto radius = geodesic(center, read(points[1]), &az);
                require(
                    std::abs(center.z - read(points[1]).z) < 1e-8,
                    "Ellipse center and radius handle must have the same height.");
                Vec corner{
                    radius * std::sin(glm::radians(az)),
                    radius * std::cos(glm::radians(az)),
                    0};
                radiusMeters = radius;
                auto rx = std::abs(corner.x), ry = std::abs(corner.y);
                require(rx > 0.001 && ry > 0.001, "Both ellipse radii must be positive.");
                points = Json::array();
                for (int i = 0; i < 256; ++i) {
                    auto t = 2 * std::numbers::pi * i / 256;
                    Vec local{rx * std::cos(t), ry * std::sin(t), 0}, p;
                    {
                        geod_direct(
                            &earth(),
                            center.y,
                            center.x,
                            glm::degrees(std::atan2(local.x, local.y)),
                            glm::length(local),
                            &p.y,
                            &p.x,
                            nullptr);
                        p.z = center.z;
                    }
                    points.push_back(array(p));
                }
            }
            require(
                points.size() >= (closed ? 3 : 2),
                closed ? "A polygon needs three vertices." : "A polyline needs two vertices.");
            if (closed && points.front() != points.back())
                points.push_back(points.front());
            parts.push_back(
                {{"points", points},
                 {"closed", closed},
                 {"hole", false},
                 {"curves", author.value("curves", Json::object())}});
        }
    }
    else {
        geometry = ordinary;
        std::function<void(Json const&)> collect = [&](Json const& g)
        {
            if (g.is_null())
                return;
            auto type = g.at("type").get<std::string>();
            if (type == "GeometryCollection")
                for (auto const& child : g.at("geometries"))
                    collect(child);
            else if (type == "MultiLineString" || type == "MultiPolygon" || type == "MultiPoint")
                for (auto const& c : g.at("coordinates"))
                    collect({{"type", type.substr(5)}, {"coordinates", c}});
            else if (type == "LineString")
                parts.push_back(
                    {{"points", g.at("coordinates")}, {"closed", false}, {"hole", false}});
            else if (type == "Polygon")
                for (size_t i = 0; i < g.at("coordinates").size(); ++i)
                    parts.push_back(
                        {{"points", g["coordinates"][i]}, {"closed", true}, {"hole", i > 0}});
        };
        collect(ordinary);
    }
    bool missingHeights = false;
    if (spatial && !authored)
        for (auto const& part : parts)
            for (auto const& point : part.at("points"))
                missingHeights |= point.size() < 3;
    if (missingHeights)
        for (auto key : {"distances", "angles", "area", "perimeter", "ticks"})
            display[key] = false;
    std::vector<std::vector<Vec>> areaRings;
    std::optional<Vec> lastPosition;
    bool areaAvailable = !missingHeights, anyArea = false, areaValidationLimited = false;
    double total = 0, area = 0, perimeter = 0;
    size_t segmentCount = 0;
    for (size_t partIndex = 0; partIndex < parts.size(); ++partIndex) {
        auto const& part = parts[partIndex];
        auto const& points = part.at("points");
        if (points.empty()) {
            sampledParts.push_back(Json::array());
            continue;
        }
        segmentCount += points.size() - 1;
        bool ring = part.at("closed");
        auto curves = part.value("curves", Json::object());
        require(curves.is_object(), "Curve controls must be keyed by segment index.");
        require(
            curves.empty() || kind == "polyline" || kind == "polygon",
            "Editable curves require an authored polyline or polygon.");
        for (auto const& item : curves.items()) {
            size_t index = 0;
            try {
                index = std::stoul(item.key());
            }
            catch (...) {
                throw std::invalid_argument("Invalid curve segment index.");
            }
            require(
                index + 1 < points.size() && std::to_string(index) == item.key(),
                "Curve segment index is outside the object.");
            require(
                item.value().is_array() && item.value().size() == 2,
                "A cubic segment needs two control handles.");
            for (auto const& point : item.value()) {
                read(point);
                require(point.size() == 3, "Curve handles require XYZ positions.");
            }
        }
        lastPosition = read(points.back());
        Path path;
        path.samples.push_back({0, read(points[0]), 0});
        std::vector<Vec> outline;
        for (auto const& p : points)
            outline.push_back(read(p));
        const auto firstSegment = cache ? cache->used : 0;
        for (size_t i = 1; i < points.size(); ++i) {
            auto a = read(points[i - 1]), b = read(points[i]);
            auto control = curves.value(std::to_string(i - 1), Json(nullptr));
            auto mix = [&](Vec x, Vec y, double t)
            {
                return interpolate(x, y, t);
            };
            std::optional<geod_geodesicline> straight;
            double straightLength = 0;
            if (authored && control.is_null()) {
                straight.emplace();
                double azimuth;
                straightLength = geodesic(a, b, &azimuth);
                require(
                    straightLength < 19990000,
                    "An antipodal control span needs an additional anchor.");
                // Match geod_direct's line initialization, including bearing rounding.
                geod_lineinit(&*straight, &earth(), a.y, a.x, azimuth, 0);
            }
            auto at = [&](double t)
            {
                if (!control.is_null()) {
                    auto c = read(control[0]), d = read(control[1]);
                    return mix(
                        mix(mix(a, c, t), mix(c, d, t), t),
                        mix(mix(c, d, t), mix(d, b, t), t),
                        t);
                }
                if (!authored)
                    return a * (1 - t) + b * t;
                Vec point;
                geod_position(&*straight, straightLength * t, &point.y, &point.x, nullptr);
                point.z = a.z + (b.z - a.z) * t;
                return point;
            };
            auto previous = path.length;
            if (cache) {
                const auto index = cache->used++;
                if (index == cache->segments.size())
                    cache->segments.emplace_back();
                auto& segment = cache->segments[index];
                if (!segment.valid || segment.a != a || segment.b != b ||
                    segment.control != control)
                {
                    Path sampled;
                    sampled.samples.push_back({0, a, 0});
                    sample(at, spatial, 0, a, 1, b, sampled);
                    segment =
                        {a, b, control, std::make_shared<Path const>(std::move(sampled)), true};
                    ++cache->evaluated;
                }
                else
                    ++cache->reused;
                require(
                    path.samples.size() + segment.path->samples.size() - 1 <= MaxVertices,
                    "Drawing exceeds the deterministic sampling budget.");
                for (size_t j = 1; j < segment.path->samples.size(); ++j) {
                    auto value = segment.path->samples[j];
                    value.chainage += previous;
                    path.samples.push_back(value);
                }
                path.length += segment.path->length;
            }
            else
                sample(at, spatial, 0, a, 1, b, path);
            auto length = path.length - previous;
            path.segments.push_back(length);
            if (!preview || !cache || !tailOnly || i + 1 == points.size())
                labelValues.push_back(
                    {{"id", "segment:" + std::to_string(partIndex) + ":" + std::to_string(i - 1)},
                     {"position", array(at(.5))},
                     {"kind", "distance"},
                     {"value", length},
                     {"heightDelta",
                      // Every endpoint uses the same horizontal datum, including a preview tail.
                      points.front().size() > 2 && points[i].size() > 2 ?
                          Json(b.z - outline.front().z) :
                          Json(nullptr)}});
        }
        if (cache)
            cache->parts.push_back({firstSegment, cache->used, !authored});
        const auto logicalCount = ring ? points.size() - 1 : points.size();
        for (size_t i = ring ? 0 : 1; i < (ring ? logicalCount : logicalCount - 1); ++i) {
            const auto previous = (i + logicalCount - 1) % logicalCount;
            Vec a = read(points[previous]), b = read(points[i]),
                c = read(points[(i + 1) % logicalCount]);
            auto before = curves.value(std::to_string(previous), Json(nullptr)),
                 after = curves.value(std::to_string(i), Json(nullptr));
            if (!before.is_null())
                a = read(before[1]);
            if (!after.is_null())
                c = read(after[0]);
            Json angle = nullptr;
            Vec u{}, v{};
            const auto lon = glm::radians(b.x), lat = glm::radians(b.y);
            const Vec east{-std::sin(lon), std::cos(lon), 0};
            const Vec north{
                -std::sin(lat) * std::cos(lon),
                -std::sin(lat) * std::sin(lon),
                std::cos(lat)};
            if (spatial || !authored) {
                auto tangent = [&](Vec target)
                {
                    if (!authored) {
                        auto origin = b;
                        if (!spatial) {
                            origin.z = 0;
                            target.z = 0;
                        }
                        auto delta = target - origin;
                        auto span = std::max(
                            {std::abs(delta.x), std::abs(delta.y), std::abs(delta.z) / 111000.0});
                        if (span <= 1e-14)
                            return Vec{};
                        auto v = cart(origin + delta * std::min(1.0, 1e-6 / span)) - cart(origin);
                        if (!spatial) {
                            if (std::abs(origin.y) == 90)
                                return Vec{};
                            auto lon = glm::radians(origin.x), lat = glm::radians(origin.y);
                            Vec normal{
                                std::cos(lat) * std::cos(lon),
                                std::cos(lat) * std::sin(lon),
                                std::sin(lat)};
                            v -= normal * glm::dot(v, normal);
                        }
                        return v;
                    }
                    auto extent = std::max(geodesic(b, target), std::abs(target.z - b.z));
                    return extent > 1e-6 ?
                        cart(interpolate(b, target, std::min(1.0, 0.01 / extent))) - cart(b) :
                        Vec{};
                };
                u = tangent(a);
                v = tangent(c);
                auto n = glm::length(u) * glm::length(v);
                if (n > 1e-12)
                    angle = glm::degrees(std::acos(std::clamp(glm::dot(u, v) / n, -1.0, 1.0)));
            }
            else {
                double az, az2;
                if (geodesic(b, a, &az) > 1e-6 && geodesic(b, c, &az2) > 1e-6 && std::abs(b.y) < 90)
                {
                    angle = std::abs(std::remainder(az2 - az, 360.0));
                    u = east * std::sin(glm::radians(az)) + north * std::cos(glm::radians(az));
                    v = east * std::sin(glm::radians(az2)) + north * std::cos(glm::radians(az2));
                }
            }
            metrics["anglesDegrees"].push_back(angle);
            if (!angle.is_null() && (!preview || !cache || !tailOnly || i + 2 == points.size())) {
                // Place the label inside the measured wedge using the same endpoint
                // tangents as the metric (including curves). Keep 3D anchors in the
                // physical plane, and 2D anchors on the ellipsoid across the dateline.
                auto bisector = glm::normalize(u) + glm::normalize(v);
                if (glm::length(bisector) < 1e-8) {
                    // A straight angle has two equivalent sides. Pick a stable one
                    // without normalizing a zero vector, including vertical 3D lines.
                    auto normal = glm::cross(east, north);
                    bisector = glm::cross(normal, u);
                    if (glm::length(bisector) < 1e-8)
                        bisector = glm::cross(east, u);
                }
                bisector = glm::normalize(bisector);
                // Use complete arm lengths so the label remains near the vertex as Bezier handles
                // move. Preserve the measured tangent wedge.
                const auto distance = .15 * std::min(path.segments[previous], path.segments[i]);
                auto anchor = b;
                if (spatial)
                    anchor = wgs(cart(b) + bisector * distance);
                else {
                    const auto azimuth = glm::degrees(
                        std::atan2(glm::dot(bisector, east), glm::dot(bisector, north)));
                    geod_direct(
                        &earth(),
                        b.y,
                        b.x,
                        azimuth,
                        distance,
                        &anchor.y,
                        &anchor.x,
                        nullptr);
                }
                labelValues.push_back(
                    {{"id", "angle:" + std::to_string(partIndex) + ":" + std::to_string(i)},
                     {"position", array(anchor)},
                     {"kind", "angle"},
                     {"value", angle}});
            }
        }
        if ((!cache || preview) && display.value("ticks", false)) {
            Json cached = Json::array();
            for (auto const& point : path.samples)
                cached.push_back({point.chainage, array(point.p)});
            markerPaths
                .push_back({{"samples", cached}, {"length", path.length}, {"ordinary", !authored}});
        }
        if (ring) {
            anyArea = true;
            perimeter += path.length;
            if (surfaceMode && !missingHeights) {
                if (!part.at("hole").get<bool>())
                    surfacePolygons.push_back(Json::array());
                Json samples = Json::array();
                for (auto const& sample : path.samples)
                    samples.push_back(array(sample.p));
                samples.back() = samples.front();
                surfacePolygons.back().push_back(std::move(samples));
            }
            if (!part.at("hole").get<bool>() && !areaRings.empty()) {
                if (!validArea(areaRings, areaValidationLimited, !authored))
                    areaAvailable = false;
                areaRings.clear();
            }
            std::vector<Vec> footprint;
            footprint.reserve(path.samples.size());
            for (auto const& point : path.samples)
                footprint.push_back(point.p);
            areaRings.push_back(authored ? std::move(footprint) : outline);
            double signedArea = 0;
            geod_polygon p;
            geod_polygon_init(&p, 0);
            for (auto const& point : path.samples)
                geod_polygon_addpoint(&earth(), &p, point.p.y, point.p.x);
            geod_polygon_compute(&earth(), &p, 0, 1, &signedArea, nullptr);
            area += (part.at("hole").get<bool>() ? -1 : 1) * std::abs(signedArea);
        }
        total += path.length;
        if (cache && !path.segments.empty()) {
            metrics["lastSegmentMeters"] = radiusMeters.value_or(
                path.segments[path.segments.size() - (ring && path.segments.size() > 1 ? 2 : 1)]);
        }
        // Physical samples remain authoritative for metrics above. Only geometry entering
        // the transient model is simplified, so camera changes cannot change measurements.
        if (!visible || (cache && preview && tailOnly)) {
            if (!visible)
                path.samples.clear();
            else if (!cache->segments.empty())
                path.samples = cache->segments[cache->used - 1].path->samples;
        }
        Json coords = Json::array();
        if (cache && preview) {
            for (auto index : previewSamples(path.samples, tolerance, presentationLimited))
                coords.push_back(array(path.samples[index].p));
        }
        else
            for (auto const& point : path.samples)
                coords.push_back(array(point.p));
        // A subpixel ring still needs three vertices; do not turn it into an invalid polygon.
        if (ring && visible && !tailOnly && coords.size() < 4 && path.samples.size() >= 4) {
            coords = {
                array(path.samples.front().p),
                array(path.samples[path.samples.size() / 3].p),
                array(path.samples[path.samples.size() * 2 / 3].p),
                array(path.samples.back().p)};
        }
        if (!authored)
            sampledParts.push_back(std::move(coords));
        else if (!coords.empty()) {
            if (ring && !tailOnly) {
                coords.back() = coords.front();
                geometry = drawingPolygonGeometry(std::move(coords));
            }
            else
                geometry = pathGeometry(coords);
        }
    }
    if (auto center = polygonLabelCenter(areaRings))
        lastPosition = center;
    if (!surfaceMode && !areaRings.empty() &&
        !validArea(areaRings, areaValidationLimited, !authored))
        areaAvailable = false;
    if (surfaceMode && !missingHeights && anyArea) {
        surface = drawingSurface(surfacePolygons);
        auto value = drawingSurfaceArea(surface);
        areaAvailable = value.is_number();
        if (areaAvailable)
            area = value.get<double>();
        author["surface"] = surface;
    }
    else
        author.erase("surface");
    metrics["segmentCount"] = segmentCount;
    metrics["measurementBasis"] = measurementBasis;
    metrics["lengthMeters"] = missingHeights ? Json(nullptr) : Json(total);
    metrics["perimeterMeters"] = missingHeights ? Json(nullptr) : Json(perimeter);
    if (anyArea && areaAvailable)
        metrics["areaSquareMeters"] = std::max(0.0, area);
    if (anyArea && !areaAvailable)
        metrics["warning"] = surfaceMode && !surface.is_null() ?
            "Surface unavailable (" + surface.value("reason", "") +
                "). The XYZ boundary is preserved and can be saved." :
            areaValidationLimited ?
            "Area unavailable: polygon validation exceeds 8,192 vertices. Geometry is preserved." :
            "Area unavailable: the projected boundary is not a simple polygon.";
    if (missingHeights) {
        metrics["warning"] =
            "3D measurements unavailable: some positions have no height. Set their coordinate "
            "heights or use 2D measurements.";
        for (auto& angle : metrics["anglesDegrees"])
            angle = nullptr;
    }
    auto anglesAvailable = !metrics["anglesDegrees"].empty() &&
        std::ranges::none_of(
            metrics["anglesDegrees"],
            [](Json const& value) { return value.is_null(); });
    metrics["availability"] = {
        {"length",
         {{"available", !missingHeights}, {"reason", missingHeights ? "missing_height" : ""}}},
        {"area",
         {{"available", anyArea && areaAvailable},
          {"reason",
           !anyArea                              ? "not_polygon" :
               areaAvailable                     ? "" :
               missingHeights                    ? "missing_height" :
               surfaceMode && !surface.is_null() ? surface.value("reason", "") :
               areaValidationLimited             ? "validation_limit" :
                                                   "invalid_footprint"}}},
        {"angles",
         {{"available", anglesAvailable},
          {"reason",
           anglesAvailable                      ? "" :
               missingHeights                   ? "missing_height" :
               metrics["anglesDegrees"].empty() ? "insufficient_points" :
                                                  "degenerate_or_undefined_orientation"}}}};
    Json presentation = authored ? Json(nullptr) : geometry;
    if (!authored) {
        size_t partIndex = 0;
        std::function<void(Json&)> replace = [&](Json& g)
        {
            if (g.is_null())
                return;
            auto type = g.value("type", "");
            if (type == "GeometryCollection")
                for (auto& child : g["geometries"])
                    replace(child);
            else if (type == "LineString")
                g["coordinates"] = sampledParts.at(partIndex++);
            else if (type == "MultiLineString" || type == "Polygon")
                for (auto& part : g["coordinates"])
                    part = sampledParts.at(partIndex++);
            else if (type == "MultiPolygon")
                for (auto& polygon : g["coordinates"])
                    for (auto& ring : polygon)
                        ring = sampledParts.at(partIndex++);
        };
        replace(presentation);
    }
    if (cache)
        cache->segments.resize(cache->used);
    Json result = {
        {"presentationGeometry", std::move(presentation)},
        {"surface", std::move(surface)},
        {"markerPaths", std::move(markerPaths)},
        {"authoring", author},
        {"geometry", std::move(geometry)},
        {"metrics", std::move(metrics)},
        {"labelValues", std::move(labelValues)},
        {"summaryPosition", lastPosition ? array(*lastPosition) : Json(nullptr)}};
    auto formatted = drawingShapeDisplay(result, author);
    result["metrics"] = std::move(formatted["metrics"]);
    result["decorations"] = std::move(formatted["decorations"]);
    if (cache && preview) {
        if (!authored)
            result["geometry"] = std::move(result["presentationGeometry"]);
        result["stats"] = {
            {"evaluatedSegments", cache->evaluated},
            {"reusedSegments", cache->reused},
            {"presentationLimited", presentationLimited}};
    }
    return result;
}

/** Display settings cannot invalidate physical geometry or its alternate measurement basis. */
nlohmann::json drawingShapeKey(Json author, Json const& ordinary, std::string const& basis)
{
    for (auto key : {"measurements", "unit", "fontSize", "text", "showSurfaceTriangles", "surface"})
        author.erase(key);
    return Json::array({std::move(author), ordinary, basis});
}

std::shared_ptr<Json const>
DrawingShapeSession::accepted(Json author, Json const& ordinary, std::string const& basis)
{
    auto key = drawingShapeKey(author, ordinary, basis);
    if (cache_->accepted && cache_->acceptedKey == key) {
        cache_->evaluated = 0;
        cache_->reused = cache_->used;
        return cache_->accepted;
    }
    auto value =
        evaluateShape(std::move(author), ordinary, cache_.get(), .02, false, true, basis, false);
    // Keep GeoJSON foreign members in source and standard export. Build native geometry from
    // populated parts.
    auto sanitize = [&](auto&& self, Json& g) -> void
    {
        if (g.is_null())
            return;
        auto type = g.at("type").get<std::string>();
        if (type.starts_with("Multi")) {
            Json parts = Json::array();
            for (auto& coordinates : g["coordinates"]) {
                Json part = {{"type", type.substr(5)}, {"coordinates", std::move(coordinates)}};
                self(self, part);
                if (!part.is_null())
                    parts.push_back(std::move(part));
            }
            g = {{"type", "GeometryCollection"}, {"geometries", std::move(parts)}};
            type = "GeometryCollection";
        }
        const auto member = type == "GeometryCollection" ? "geometries" : "coordinates";
        for (auto it = g.begin(); it != g.end();)
            if (it.key() != "type" && it.key() != member)
                it = g.erase(it);
            else
                ++it;
        if (type == "GeometryCollection") {
            for (auto& part : g[member])
                self(self, part);
            auto& parts = g[member];
            parts.erase(std::remove(parts.begin(), parts.end(), Json(nullptr)), parts.end());
        }
        if (g[member].empty())
            g = nullptr;
    };
    sanitize(sanitize, value["presentationGeometry"]);
    // Presentation is cheap and owned by the row. The cached result is numeric only.
    value.erase("decorations");
    value.erase("authoring");
    value["metrics"].erase("markerLimit");
    value["metrics"].erase("lastSegmentMeters");
    cache_->acceptedKey = std::move(key);
    cache_->accepted = std::make_shared<Json const>(std::move(value));
    return cache_->accepted;
}

nlohmann::json const& DrawingShapeSession::markerPaths() const
{
    if (!cache_->markers) {
        Json paths = Json::array();
        for (auto const& part : cache_->parts) {
            Json samples = Json::array();
            double length = 0;
            for (size_t i = part.begin; i < part.end; ++i) {
                auto const& path = *cache_->segments[i].path;
                for (size_t j = i == part.begin ? 0 : 1; j < path.samples.size(); ++j)
                    samples
                        .push_back({length + path.samples[j].chainage, array(path.samples[j].p)});
                length += path.length;
            }
            paths.push_back(
                {{"samples", std::move(samples)}, {"length", length}, {"ordinary", part.ordinary}});
        }
        cache_->markers = std::make_shared<Json const>(std::move(paths));
    }
    return *cache_->markers;
}

/** Map and helper totals share quantity, basis and unit semantics. A single
 * segment already has a length label on the map, but no other length in a helper. */
void appendDrawingTotals(
    Json& tags, Json const& metrics, Json const& display, std::string const& unit,
    std::string const& prefix, bool helper)
{
    auto add = [&](std::string const& name, std::string const& value) {
        auto key = prefix + " " + name;
        if (helper)
            tags.push_back({{"key", key}, {"value", value}});
        else
            tags.push_back(key + " " + value);
    };
    const auto polygon = metrics["availability"]["area"]["reason"] != "not_polygon";
    if (!polygon && metrics.value("segmentCount", 0) > (helper ? 0 : 1) && display.value("distances", false) &&
        display.value("total", true) && metrics["lengthMeters"].is_number())
        add("total", drawingMeasurementLabel(metrics["lengthMeters"], unit));
    if (display.value("area", false) && metrics["areaSquareMeters"].is_number())
        add(prefix == "3D" ? "surface area" : "area",
            drawingMeasurementLabel(metrics["areaSquareMeters"], unit, true));
    if (polygon && display.value("perimeter", false) && metrics["perimeterMeters"].is_number())
        add("perimeter", drawingMeasurementLabel(metrics["perimeterMeters"], unit));
}

/** Rebuild labels and marker visibility without resampling or retriangulating geometry. */
nlohmann::json
drawingShapeDisplay(Json const& value, Json const& author, Json const& paths, Json const& alternate)
{
    auto display = author.value("measurements", Json::object());
    require(display.is_object(), "Measurements must be an object.");
    for (auto key :
         {"enabled",
          "distances",
          "angles",
          "area",
          "perimeter",
          "ground",
          "physical",
          "heightDelta",
          "total",
          "ticks"})
        if (display.contains(key))
            require(display[key].is_boolean(), "Measurement toggles must be boolean.");
    auto unit = author.value("unit", "meters");
    require(unit == "meters" || unit == "kilometers" || unit == "miles", "Unknown drawing units.");
    const auto font = author.value("fontSize", 13.0),
               interval = display.value("intervalMeters", 100.0);
    require(std::isfinite(font) && font >= 8 && font <= 48, "Annotation size must be 8–48 pixels.");
    require(std::isfinite(interval) && interval > 0, "Marker interval must be positive meters.");
    const auto marker = display.value("marker", "point");
    require(marker == "point" || marker == "tick", "Unknown marker style.");
    Json result = {{"metrics", value.at("metrics")}, {"decorations", Json::array()}};
    auto add =
        [&](Json const& position,
            std::string const& text,
            std::string const& role,
            std::string const& id)
    {
        if (std::abs(position[1].get<double>()) <= MercatorLimit)
            result["decorations"].push_back(
                {{"position", position},
                 {"text", text},
                 {"role", role},
                 {"fontSize", role == "angle-label" ? 11.0 : font},
                 {"id", id}});
    };
    const auto kind = author.value("kind", "");
    if (kind == "annotation") {
        auto text = author.value("text", "");
        require(text.size() <= 4096, "Annotation is limited to 4096 UTF-8 bytes.");
        add(author.at("points")[0], text, "annotation-label", "annotation");
    }
    if (!display.value("enabled", true) || display.empty())
        return result;
    const Json* physical = value["metrics"].value("measurementBasis", "physical") == "physical" ?
        &value :
        alternate.is_null() ?
        nullptr :
        &alternate;
    const Json* ground = value["metrics"].value("measurementBasis", "physical") == "ground" ?
        &value :
        alternate.is_null() ?
        nullptr :
        &alternate;
    struct Block
    {
        Json position;
        std::string role;
        Json tags = Json::array();
    };
    std::map<std::string, Block> blocks;
    const auto positional = kind != "point" && kind != "annotation";
    auto consume = [&](Json const* basis, bool shown, std::string const& prefix)
    {
        if (!basis || !positional)
            return;
        auto const& metrics = basis->at("metrics");
        for (auto const& item : basis->at("labelValues")) {
            auto const type = item.at("kind").get<std::string>();
            if (kind == "ellipse")
                continue;  // A continuous ellipse has no authored corner/segment labels.
            const auto id = item.at("id").get<std::string>();
            auto& block = blocks[id];
            if (block.position.is_null())
                block.position = item["position"];
            block.role = type == "distance" ? "segment-label" : "angle-label";
            if (shown && item["value"].is_number() &&
                (type == "angle" || metrics["lengthMeters"].is_number()) &&
                display.value(type == "distance" ? "distances" : "angles", false))
            {
                auto text = type == "angle" ? drawingAngleLabel(item["value"]) :
                                              drawingMeasurementLabel(item["value"], unit);
                if (type == "angle") {
                    // Physical is consumed first. Only distinguish the bases
                    // when both are visible and their rounded values differ.
                    if (block.tags.empty())
                        block.tags.push_back(text);
                    else if (block.tags.front() != text) {
                        block.tags.front() = "3D " + block.tags.front().get<std::string>();
                        block.tags.push_back("2D " + text);
                    }
                }
                else
                    block.tags.push_back(prefix + " " + text);
            }
        }
        if (!shown || basis->at("summaryPosition").is_null())
            return;
        auto& summary = blocks["summary"];
        summary.role = "summary-label";
        if (summary.position.is_null())
            summary.position = basis->at("summaryPosition");
        appendDrawingTotals(summary.tags, metrics, display, unit, prefix, false);
    };
    // Both numeric bases share one anchor/text block; physical anchors keep elevated geometry
    // attached.
    consume(physical, display.value("physical", true), "3D");
    consume(ground, display.value("ground", true), "2D");
    if (physical && kind != "ellipse" && display.value("heightDelta", true))
        for (auto const& item : physical->at("labelValues")) {
            if (item["kind"] != "distance" || !item.value("heightDelta", Json(nullptr)).is_number())
                continue;
            auto& block = blocks[item.at("id").get<std::string>()];
            block.position = item["position"];
            block.role = "segment-label";
            const auto delta = item["heightDelta"].get<double>();
            block.tags.push_back(std::string("Δh ") + (delta >= 0 ? "+" : "") + drawingMeasurementLabel(delta, unit));
        }
    for (auto const& [id, block] : blocks) {
        std::string text;
        for (auto const& tag : block.tags) {
            if (!text.empty())
                text += "\n";
            text += tag.get<std::string>();
        }
        if (!text.empty())
            add(block.position, text, block.role, id);
    }
    if (display.value("ticks", false)) {
        auto markers =
            drawingMarkerDecorations(paths.is_null() ? value.at("markerPaths") : paths, author);
        result["metrics"]["markerLimit"] = markers["limited"];
        for (auto& item : markers["decorations"])
            result["decorations"].push_back(std::move(item));
    }
    return result;
}

nlohmann::json evaluateDrawingShape(
    nlohmann::json author,
    nlohmann::json const& ordinary,
    std::string const& measurementBasis)
{
    return evaluateShape(std::move(author), ordinary, nullptr, 0.02, false, true, measurementBasis);
}

nlohmann::json DrawingShapeSession::evaluate(
    nlohmann::json author,
    nlohmann::json const& ordinary,
    double toleranceMeters,
    bool tailOnly,
    bool visible,
    std::string const& measurementBasis)
{
    require(
        std::isfinite(toleranceMeters) && toleranceMeters >= 0.02 && toleranceMeters <= 50000,
        "Preview tolerance must be between 0.02 and 50,000 meters.");
    return evaluateShape(
        std::move(author),
        ordinary,
        cache_.get(),
        toleranceMeters,
        tailOnly,
        visible,
        measurementBasis);
}

/** Cull chainage intervals on cached paths and draw bounded, tangent-oriented marker strokes. */
nlohmann::json drawingMarkerDecorations(Json const& paths, Json const& author, Json const& viewport)
{
    auto display = author.value("measurements", Json::object());
    double interval = display.value("intervalMeters", 100.0);
    Json decorations = Json::array();
    if (!display.value("enabled", true) || !display.value("ticks", false))
        return Json{{"decorations", decorations}, {"limited", false}};
    size_t remaining = 1000;
    bool limited = false;
    const bool visible = viewport.contains("west") && viewport.contains("south") &&
        viewport.contains("width") && viewport.contains("height");
    double mpp = visible ?
        viewport.value("metersPerPixel", 1.0) :
        std::clamp(interval * .015, .2, 100.0);
    if (!std::isfinite(mpp) || mpp <= 0)
        mpp = 1;
    for (auto const& cached : paths) {
        Path path;
        for (auto const& item : cached["samples"])
            path.samples.push_back({0, read(item[1]), item[0].get<double>()});
        if (path.samples.empty())
            continue;
        path.length = cached["length"];
        bool ordinary = cached.value("ordinary", false);
        std::vector<std::pair<double, double>> ranges;
        if (!visible)
            ranges.emplace_back(0, path.length);
        else {
            double west = viewport.at("west"), south = viewport.at("south");
            double east = west + viewport.at("width").get<double>(),
                   north = south + viewport.at("height").get<double>();
            // Liang–Barsky clipping on small cached geographic spans; never iterate billions of
            // markers.
            for (size_t i = 1; i < path.samples.size(); ++i) {
                auto const& a = path.samples[i - 1];
                auto const& b = path.samples[i];
                for (int wrap = -1; wrap <= 1; ++wrap) {
                    double x = a.p.x + wrap * 360.0, dx = std::remainder(b.p.x - a.p.x, 360.0),
                           dy = b.p.y - a.p.y, lo = 0, hi = 1;
                    auto clip = [&](double p, double q)
                    {
                        if (std::abs(p) < 1e-14)
                            return q >= 0;
                        double t = q / p;
                        if (p < 0)
                            lo = std::max(lo, t);
                        else
                            hi = std::min(hi, t);
                        return lo <= hi;
                    };
                    if (clip(-dx, x - west) && clip(dx, east - x) && clip(-dy, a.p.y - south) &&
                        clip(dy, north - a.p.y))
                    {
                        double from = a.chainage + (b.chainage - a.chainage) * lo,
                               to = a.chainage + (b.chainage - a.chainage) * hi;
                        if (!ranges.empty() && from <= ranges.back().second + 1e-6)
                            ranges.back().second = std::max(ranges.back().second, to);
                        else
                            ranges.emplace_back(from, to);
                    }
                }
            }
        }
        double count = 0;
        for (auto range : ranges)
            count += std::max(
                0.0,
                std::floor(range.second / interval) -
                    std::max(1.0, std::ceil(range.first / interval)) + 1);
        double stride = std::max(
            {1.0,
             std::ceil(count / std::max(size_t{1}, remaining)),
             std::ceil(7 * mpp / interval)});
        limited |= stride > 1;
        for (auto range : ranges) {
            auto first = std::max(1.0, std::ceil(range.first / interval));
            double index = std::ceil(first / stride) * stride;
            for (; remaining && index * interval <= range.second + 1e-7; index += stride) {
                double chainage = index * interval;
                auto position = atChainage(path, chainage, ordinary);
                if (std::abs(position.y) > MercatorLimit)
                    continue;
                Json decoration{
                    {"position", array(position)},
                    {"role", display.value("marker", "point")},
                    {"fontSize", author.value("fontSize", 13.0)},
                    {"text",
                     std::fmod(index, 5.0) == 0 ?
                         drawingMeasurementLabel(chainage, display.value("unit", author.value("unit", "meters"))) :
                         ""}};
                if (display.value("marker", "point") == "tick") {
                    auto before = atChainage(path, std::max(0.0, chainage - .1), ordinary);
                    auto after = atChainage(path, std::min(path.length, chainage + .1), ordinary);
                    Vec a, b;
                    {
                        double az;
                        geodesic(before, after, &az);
                        a = b = position;
                        geod_direct(
                            &earth(),
                            position.y,
                            position.x,
                            az - 90,
                            3 * mpp,
                            &a.y,
                            &a.x,
                            nullptr);
                        geod_direct(
                            &earth(),
                            position.y,
                            position.x,
                            az + 90,
                            3 * mpp,
                            &b.y,
                            &b.x,
                            nullptr);
                    }
                    decoration["line"] = {array(a), array(b)};
                }
                decorations.push_back(std::move(decoration));
                --remaining;
            }
        }
    }
    return {{"decorations", decorations}, {"limited", limited}};
}

/** Count logical edges once for all authored open/closed path operations. */
size_t drawingPathSegmentCount(Json const& author)
{
    const auto kind = author.value("kind", "");
    const auto& points = author.at("points");
    require(
        (kind == "polyline" || kind == "polygon") && points.is_array() && points.size() <= 10000,
        "Choose an authored polyline or polygon with at most 10,000 vertices.");
    require(points.size() >= (kind == "polygon" ? 3 : 2), "Not enough path vertices.");
    return kind == "polygon" ? points.size() : points.size() - 1;
}

/** A bounded native edge descriptor shares geographic cubic midpoints and cyclic endpoints. */
Json drawingPathSegment(Json const& author, size_t index)
{
    require(index < drawingPathSegmentCount(author), "Segment index is outside the object.");
    const auto& points = author.at("points");
    const auto next = (index + 1) % points.size();
    auto a = read(points[index]), b = read(points[next]);
    const auto key = std::to_string(index);
    const auto* control = author.contains("curves") && author["curves"].contains(key) ?
        &author["curves"][key] :
        nullptr;
    auto mix = [](Vec x, Vec y)
    {
        return interpolate(x, y, .5);
    };
    auto midpoint = mix(a, b);
    if (control) {
        auto c = read(control->at(0)), d = read(control->at(1));
        midpoint = mix(mix(mix(a, c), mix(c, d)), mix(mix(c, d), mix(d, b)));
    }
    return {
        {"index", index},
        {"start", points[index]},
        {"end", points[next]},
        {"position", array(midpoint)},
        {"curved", control != nullptr}};
}

/** Native vertex edits retain curve indexing and qualify geographic splits against the source
 * curve. */
nlohmann::json editDrawingControls(Json author, Json const& operation)
{
    normalizeDrawingControls(author);
    auto& points = author.at("points");
    auto index = operation.at("index").get<size_t>();
    auto type = operation.at("type").get<std::string>();
    require(points.is_array() && index < points.size(), "Vertex index is outside the object.");
    auto curves = author.value("curves", Json::object());
    auto mix = [&](Vec a, Vec b, double t)
    {
        return interpolate(a, b, t);
    };
    if (type == "curve") {
        require(index < drawingPathSegmentCount(author), "Choose an authored path segment.");
        if (operation.value("enabled", true)) {
            auto edge = drawingPathSegment(author, index);
            auto a = read(edge["start"]), b = read(edge["end"]);
            if (!curves.contains(std::to_string(index)))
                curves[std::to_string(index)] = {
                    array(mix(a, b, 1.0 / 3)),
                    array(mix(a, b, 2.0 / 3))};
        }
        else
            curves.erase(std::to_string(index));
        author["curves"] = curves;
        return author;
    }
    Json updated = Json::object();
    if (type == "deleteVertex") {
        for (auto const& item : curves.items()) {
            auto segment = std::stoul(item.key());
            if (segment == index ||
                (author.at("kind") == "polygon" ? (segment + 1) % points.size() : segment + 1) ==
                    index)
                continue;
            updated[std::to_string(segment > index ? segment - 1 : segment)] = item.value();
        }
        points.erase(index);
    }
    else {
        auto edge = drawingPathSegment(author, index);
        auto a = read(edge["start"]), b = read(edge["end"]);
        auto control = curves.value(std::to_string(index), Json(nullptr));
        Vec middle = mix(a, b, .5);
        for (auto const& item : curves.items()) {
            auto segment = std::stoul(item.key());
            if (segment != index)
                updated[std::to_string(segment > index ? segment + 1 : segment)] = item.value();
        }
        if (!control.is_null()) {
            auto c = read(control[0]), d = read(control[1]);
            auto ac = mix(a, c, .5), cd = mix(c, d, .5), db = mix(d, b, .5);
            auto left = mix(ac, cd, .5), right = mix(cd, db, .5);
            middle = mix(left, right, .5);
            auto cubic = [&](Vec p, Vec q, Vec r, Vec u, double t)
            {
                return mix(
                    mix(mix(p, q, t), mix(q, r, t), t),
                    mix(mix(q, r, t), mix(r, u, t), t),
                    t);
            };
            // Planar de Casteljau is exact; validate adaptive geographic samples against their
            // error tolerance.
            Path original;
            original.samples.push_back({0, a, 0});
            sample([&](double t) { return cubic(a, c, d, b, t); }, true, 0, a, 1, b, original);
            for (auto const& point : original.samples) {
                auto split = point.t <= .5 ?
                    cubic(a, ac, left, middle, point.t * 2) :
                    cubic(middle, right, db, b, point.t * 2 - 1);
                require(
                    glm::length(cart(split) - cart(point.p)) <= .01,
                    "This geographic curve cannot be split within 1 cm. Convert it to sampled "
                    "geometry before inserting here.");
            }
            updated[std::to_string(index)] = {array(ac), array(left)};
            updated[std::to_string(index + 1)] = {array(right), array(db)};
        }
        points.insert(points.begin() + index + 1, array(middle));
    }
    author["curves"] = updated;
    return author;
}

/** Keep endpoints and deliberate corners; split the error budget between smoothing and reduction.
 * Work is bounded even for adversarial zigzags: an unfinished interval retains its controls. */
nlohmann::json filterDrawingStroke(Json author, double tolerance)
{
    normalizeDrawingControls(author);
    require(
        std::isfinite(tolerance) && tolerance > 0 && tolerance <= 50000,
        "Stroke tolerance must be in (0, 50000] meters.");
    require(
        author.value("kind", "") == "polyline" && author.value("curves", Json::object()).empty(),
        "Stroke filtering requires an uncurved polyline.");
    require(author.value("version", 0) == 2, "Stroke filtering requires version 2 XYZ controls.");
    const auto& input = author.at("points");
    require(
        input.is_array() && input.size() <= 10000,
        "Stroke filtering supports at most 10,000 positions.");
    std::vector<Vec> original, physical;
    for (auto const& value : input) {
        require(value.size() == 3, "Stroke controls require XYZ positions.");
        auto p = read(value);
        original.push_back(p);
        physical.push_back(cart(p));
    }
    if (input.size() < 3)
        return author;
    auto smoothed = original;
    std::vector<bool> keep(input.size(), false);
    keep.front() = keep.back() = true;
    for (size_t i = 1; i + 1 < input.size(); ++i) {
        const auto before = physical[i] - physical[i - 1], after = physical[i + 1] - physical[i];
        const double a = glm::length(before), b = glm::length(after);
        keep[i] = std::min(a, b) > tolerance * 2 && glm::dot(before, after) < a * b * std::sqrt(.5);
        if (keep[i])
            continue;
        auto delta = (physical[i - 1] + physical[i + 1] - physical[i] * 2.0) * .25;
        const double length = glm::length(delta);
        if (length > tolerance * .25)
            delta *= tolerance * .25 / length;
        auto p = wgs(physical[i] + delta);
        // Smooth horizontal jitter without changing chosen elevations.
        p.z = original[i].z;
        if (glm::length(cart(p) - physical[i]) <= tolerance * .26)
            smoothed[i] = p;
    }
    std::vector<std::pair<size_t, size_t>> pending;
    size_t first = 0;
    for (size_t i = 1; i < keep.size(); ++i)
        if (keep[i]) {
            pending.emplace_back(first, i);
            first = i;
        }
    size_t comparisons = 0;
    while (!pending.empty()) {
        auto [a, b] = pending.back();
        pending.pop_back();
        if (b - a < 2)
            continue;
        if (comparisons + b - a > 250000) {
            for (size_t i = a + 1; i < b; ++i)
                keep[i] = true;
            continue;
        }
        if (geodesic(smoothed[a], smoothed[b]) >= 19990000) {
            const auto middle = (a + b) / 2;
            keep[middle] = true;
            pending.emplace_back(a, middle);
            pending.emplace_back(middle, b);
            continue;
        }
        const auto origin = cart(smoothed[a]), chord = cart(smoothed[b]) - origin;
        const double squared = glm::dot(chord, chord);
        double worst = tolerance * .5;
        size_t selected = a;
        for (size_t i = a + 1; i < b; ++i) {
            ++comparisons;
            const auto p = cart(smoothed[i]);
            const double t = squared > 0 ?
                std::clamp(glm::dot(p - origin, chord) / squared, 0.0, 1.0) :
                0;
            // Validate against the same geodesic/height interpolation used by authored lines.
            const double error = glm::length(p - cart(interpolate(smoothed[a], smoothed[b], t)));
            if (error > worst) {
                worst = error;
                selected = i;
            }
        }
        if (selected != a) {
            keep[selected] = true;
            pending.emplace_back(a, selected);
            pending.emplace_back(selected, b);
        }
    }
    Json result = Json::array();
    for (size_t i = 0; i < keep.size(); ++i)
        if (keep[i])
            result.push_back(i == 0 || i + 1 == keep.size() ? input[i] : array(smoothed[i]));
    author["points"] = std::move(result);
    return author;
}

std::string drawingEvaluate(std::string const& text)
{
    auto request = Json::parse(text);
    if (request.value("action", "") == "stroke")
        return filterDrawingStroke(request.at("authoring"), request.at("toleranceMeters")).dump();
    if (request.value("action", "") == "segment-handles") {
        auto author = request.at("authoring");
        normalizeDrawingControls(author);
        Json result = Json::array();
        for (size_t i = 0; i < drawingPathSegmentCount(author); ++i)
            result.push_back(drawingPathSegment(author, i)["position"]);
        return result.dump();
    }
    if (request.value("action", "") == "capabilities")
        return Json{
            {"authoringVersion", 2},
            {"measurementBases", {"ground", "physical"}},
            {"maxAuthoringPoints", 10000},
            {"maxSamples", MaxVertices},
            {"maxAreaVertices", 8192},
            {"mercatorLatitudeLimit", MercatorLimit},
            {"maxMarkers", 1000},
            {"pathSemantics", {"authored-geodesic", "imported-coordinate-linear"}},
            {"curveKinds", {"polyline", "polygon"}},
            {"controlPage", {{"maxRows", 100}, {"maxBytes", 65536}}},
            {"surface",
             {{"algorithm", "newell-earcut-1"},
              {"samplingVersion", 1},
              {"toleranceMeters", .02},
              {"maxSamples", 8192},
              {"maxExtentMeters", 100000},
              {"maxMeshPoints", 300000}}}}
            .dump();
    if (request.value("action", "") == "segment") {
        auto author = request.at("authoring");
        normalizeDrawingControls(author);
        const auto count = drawingPathSegmentCount(author);
        auto target = cart(read(request.at("position")));
        double best = std::numeric_limits<double>::infinity();
        size_t selected = 0;
        for (size_t index = 0; index < count; ++index) {
            auto edge = drawingPathSegment(author, index);
            auto part = author;
            part["kind"] = "polyline";
            part["points"] = {edge["start"], edge["end"]};
            part["measurements"] = Json::object();
            part["curves"] = Json::object();
            if (author.value("curves", Json::object()).contains(std::to_string(index)))
                part["curves"]["0"] = author["curves"][std::to_string(index)];
            auto shape = evaluateDrawingShape(part);
            std::function<void(Json const&)> visit = [&](Json const& geometry)
            {
                if (geometry.value("type", "") == "GeometryCollection") {
                    for (auto const& child : geometry["geometries"])
                        visit(child);
                    return;
                }
                auto const& coordinates = geometry.at("coordinates");
                for (size_t i = 1; i < coordinates.size(); ++i) {
                    auto a = cart(read(coordinates[i - 1])), b = cart(read(coordinates[i])),
                         v = b - a;
                    auto length = glm::dot(v, v);
                    auto t = length > 0 ?
                        std::clamp(glm::dot(target - a, v) / length, 0.0, 1.0) :
                        0.0;
                    auto distance = glm::length(target - a - v * t);
                    if (distance < best) {
                        best = distance;
                        selected = index;
                    }
                }
            };
            visit(shape["geometry"]);
        }
        return Json{{"index", selected}, {"distanceMeters", best}}.dump();
    }
    if (request.value("action", "") == "controls") {
        auto a = read(request.at("points")[0]), b = read(request.at("points")[1]);
        return Json::array({array(interpolate(a, b, 1.0 / 3)), array(interpolate(a, b, 2.0 / 3))})
            .dump();
    }
    return evaluateDrawingShape(
               request.at("authoring"),
               request.value("geometry", Json(nullptr)),
               request.value("measurementBasis", "physical"))
        .dump();
}
}  // namespace erdblick
