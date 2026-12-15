#include "drawing.h"
#include "drawing-surface.h"
#include "mapget/model/geojson-import.h"
#include "mapget/model/mapschema.h"
#include "mapget/model/stringpool.h"
#include "simfil/model/json.h"
#include <fast_float/fast_float.h>
#include <algorithm>
#include <cctype>
#include <cmath>
#include <functional>
#include <limits>
#include <map>
#include <regex>
#include <set>
#include <sstream>
#include <stdexcept>

namespace erdblick
{
namespace
{
using Json = nlohmann::json;
constexpr size_t MaxBytes = 32U * 1024U * 1024U;
constexpr size_t MaxRows = 100000;
constexpr size_t MaxVertices = 1000000;
constexpr size_t MaxDepth = 64;
constexpr double MercatorLatitude = 85.0511287798066;
constexpr std::string_view FeatureType = "DrawingFeature";
constexpr std::string_view GeneratedMember = "erdblick:generated";

/** Fail with a source-addressable diagnostic before publishing a candidate. */
[[noreturn]] void invalid(std::string const& path, std::string const& message)
{
    throw std::invalid_argument(path + ": " + message);
}

/** Validate geographic input independently of a particular map projection. */
void position(double longitude, double latitude, double altitude = 0)
{
    if (!std::isfinite(longitude) || !std::isfinite(latitude) || !std::isfinite(altitude) ||
        longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90)
        invalid(
            "Position",
            "expected finite WGS84 longitude [-180, 180], latitude [-90, 90], and height");
}

/** Validate without the DOM callback parser's repeated scans of growing arrays. */
struct DrawingJsonValidator : nlohmann::json_sax<Json>
{
    std::vector<std::set<std::string>> keys;
    size_t depth = 0;
    bool scalar() const
    {
        if (depth > MaxDepth)
            invalid("JSON", "nesting exceeds 64 levels");
        return true;
    }
    bool null() override { return scalar(); }
    bool boolean(bool) override { return scalar(); }
    bool number_integer(number_integer_t) override { return scalar(); }
    bool number_unsigned(number_unsigned_t) override { return scalar(); }
    bool number_float(number_float_t, string_t const&) override { return scalar(); }
    bool string(string_t&) override { return scalar(); }
    bool binary(binary_t&) override { return scalar(); }
    bool start_object(size_t) override
    {
        scalar();
        ++depth;
        keys.emplace_back();
        return true;
    }
    bool end_object() override
    {
        --depth;
        keys.pop_back();
        return true;
    }
    bool start_array(size_t) override
    {
        scalar();
        ++depth;
        return true;
    }
    bool end_array() override
    {
        --depth;
        return true;
    }
    bool key(string_t& value) override
    {
        scalar();
        if (!keys.back().insert(value).second)
            invalid("JSON", "duplicate member '" + value + "'");
        return true;
    }
    bool parse_error(size_t, std::string const&, nlohmann::detail::exception const& error) override
    {
        invalid("JSON", error.what());
    }
};

/** Keep duplicate/depth checks and exact numbers, with linear passes over large documents. */
Json parseJson(std::string const& text)
{
    DrawingJsonValidator validator;
    Json::sax_parse(text, &validator);
    return Json::parse(text);
}

/** Change whitespace only; numeric lexemes and string escapes never pass through a DOM round trip.
 */
std::string readableJson(std::string const& text, bool* limited = nullptr)
{
    if (text.size() > MaxBytes)
        invalid("Format", "maximum supported input is 32 MiB");
    DrawingJsonValidator validator;
    Json::sax_parse(text, &validator);
    bool bom = text.starts_with("\xef\xbb\xbf"), quoted = false, escaped = false;
    std::string result = bom ? "\xef\xbb\xbf" : "";
    result.reserve(std::min(MaxBytes, text.size() + text.size() / 4));
    size_t depth = 0;
    char previous = 0;
    auto newline = [&]
    {
        result += '\n';
        result.append(depth * 2, ' ');
    };
    for (size_t i = bom ? 3 : 0; i < text.size(); ++i) {
        char c = text[i];
        if (quoted) {
            result += c;
            if (escaped)
                escaped = false;
            else if (c == '\\')
                escaped = true;
            else if (c == '"')
                quoted = false;
        }
        else if (c == '"') {
            quoted = true;
            result += c;
            previous = c;
        }
        else if (c == ' ' || c == '\t' || c == '\r' || c == '\n')
            continue;
        else {
            if (c == '{' || c == '[') {
                result += c;
                ++depth;
                size_t next = i + 1;
                while (next < text.size() && std::isspace(static_cast<unsigned char>(text[next])))
                    ++next;
                if (next < text.size() && text[next] != '}' && text[next] != ']')
                    newline();
            }
            else if (c == '}' || c == ']') {
                --depth;
                if (previous != '{' && previous != '[')
                    newline();
                result += c;
            }
            else if (c == ',') {
                result += c;
                newline();
            }
            else if (c == ':')
                result += ": ";
            else
                result += c;
            previous = c;
        }
        if (result.size() + 1 > MaxBytes) {
            if (limited)
                *limited = true;
            return text;
        }
    }
    result += '\n';
    return result;
}

/** Reject property values the native scalar model cannot represent faithfully. */
void validateProperties(Json const& value, std::string const& path)
{
    if (value.is_number_unsigned() &&
        value.get<uint64_t>() > uint64_t(std::numeric_limits<int64_t>::max()))
        invalid(path, "integer property exceeds the native signed 64-bit range");
    if (value.is_number_float() && !std::isfinite(value.get<double>()))
        invalid(path, "numeric property must be finite");
    if (value.is_structured())
        for (auto const& item : value.items())
            validateProperties(item.value(), path + "/" + item.key());
}

/** Preserve arbitrary JSON as ordinary data, owning string values outside the field-name
 * dictionary. */
simfil::ModelNode::Ptr plainJson(Json const& value, simfil::ModelPool& model)
{
    if (value.is_null())
        return model.resolve<simfil::ModelNode>(
            simfil::ModelNodeAddress{simfil::Model::Null, 1},
            simfil::ScalarValueType{});
    if (value.is_boolean())
        return model.newSmallValue(value.get<bool>());
    if (value.is_string()) {
        auto node = model.tryNewValue(std::string_view(value.get_ref<std::string const&>()));
        if (!node)
            throw std::runtime_error(node.error().message);
        return *node;
    }
    if (value.is_number()) {
        auto node = value.is_number_float() ?
            model.tryNewValue(value.get<double>()) :
            model.tryNewValue(value.get<int64_t>());
        if (!node)
            throw std::runtime_error(node.error().message);
        return *node;
    }
    if (value.is_array()) {
        auto array = model.tryNewArray(value.size(), true);
        if (!array)
            throw std::runtime_error(array.error().message);
        for (auto const& child : value)
            (*array)->append(plainJson(child, model));
        return *array;
    }
    auto object = model.tryNewObject(value.size(), true);
    if (!object)
        throw std::runtime_error(object.error().message);
    for (auto const& [key, child] : value.items()) {
        auto added = (*object)->addField(key, plainJson(child, model));
        if (!added)
            throw std::runtime_error(added.error().message);
    }
    return *object;
}

/** Parse a complete decimal token with no locale or partial-number acceptance. */
double number(std::string_view token, std::string const& path)
{
    constexpr auto format = fast_float::chars_format::general |
        fast_float::chars_format::allow_leading_plus;
    double result = 0;
    auto const parsed =
        fast_float::from_chars(token.data(), token.data() + token.size(), result, format);
    if (token.empty() || parsed.ec != std::errc{} || parsed.ptr != token.data() + token.size() ||
        !std::isfinite(result))
        invalid(path, "expected a finite decimal number");
    return result;
}

/** Recognize optional height; nonnumeric descriptions remain ordinary text. */
bool numericToken(std::string const& token)
{
    static std::regex const pattern(R"([+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)");
    return std::regex_match(token, pattern);
}

/** Flatten only runtime geometry, preserving every component and hole in file order. */
void geometryParts(
    Json const& geometry,
    Json& parts,
    size_t& vertices,
    std::string const& path,
    size_t depth = 0)
{
    if (geometry.is_null())
        return;
    if (depth > MaxDepth || !geometry.is_object() || !geometry.contains("type") ||
        !geometry["type"].is_string())
        invalid(path, "expected a geometry object with a type");
    if (geometry.contains("crs"))
        invalid(path, "legacy CRS is unsupported; convert to WGS84 GeoJSON");
    auto const type = geometry["type"].get<std::string>();
    if (type == "GeometryCollection") {
        if (!geometry.contains("geometries") || !geometry["geometries"].is_array())
            invalid(path, "GeometryCollection requires a geometries array");
        for (size_t i = 0; i < geometry["geometries"].size(); ++i)
            geometryParts(
                geometry["geometries"][i],
                parts,
                vertices,
                path + "/geometries/" + std::to_string(i),
                depth + 1);
        return;
    }
    if (!geometry.contains("coordinates") || !geometry["coordinates"].is_array())
        invalid(path, "geometry requires a coordinates array");
    auto const& coordinates = geometry["coordinates"];
    if (type == "MultiPoint" || type == "MultiLineString" || type == "MultiPolygon") {
        for (size_t i = 0; i < coordinates.size(); ++i)
            geometryParts(
                {{"type", type.substr(5)}, {"coordinates", coordinates[i]}},
                parts,
                vertices,
                path + "/coordinates/" + std::to_string(i),
                depth + 1);
        return;
    }
    auto checkPosition = [&](Json const& p)
    {
        if (!p.is_array() || (p.size() != 2 && p.size() != 3) ||
            !std::ranges::all_of(p, [](auto const& n) { return n.is_number(); }))
            invalid(path, "positions must contain two or three numbers");
        position(p[0].get<double>(), p[1].get<double>(), p.size() == 3 ? p[2].get<double>() : 0);
        if (++vertices > MaxVertices)
            invalid(path, "document exceeds 1,000,000 vertices");
    };
    if (type != "Point" && type != "LineString" && type != "Polygon")
        invalid(path, "unsupported geometry type '" + type + "'");
    // Empty coordinates remain listed and editable without inventing a point.
    if (coordinates.empty())
        return;
    if (type == "Point")
        checkPosition(coordinates);
    else if (type == "LineString") {
        if (coordinates.size() < 2)
            invalid(path, "a line needs at least two positions");
        for (auto const& p : coordinates)
            checkPosition(p);
    }
    else if (type == "Polygon") {
        for (auto const& ring : coordinates) {
            if (!ring.is_array() || ring.size() < 4 || ring.front() != ring.back())
                invalid(path, "polygon rings need at least four positions and exact closure");
            for (auto const& p : ring)
                checkPosition(p);
        }
    }
    else
        invalid(path, "unsupported geometry type '" + type + "'");
    // Omit foreign geometry members, including mapget decorations.
    parts.push_back({{"type", type}, {"coordinates", coordinates}});
}

/** Traverse validated multipart geometry uniformly for bounds, positions and materialization. */
void eachGeometryPart(Json const& geometry, std::function<void(Json const&)> const& visit)
{
    if (geometry.is_null())
        return;
    auto const type = geometry.at("type").get<std::string>();
    if (type == "GeometryCollection") {
        for (auto const& child : geometry.at("geometries"))
            eachGeometryPart(child, visit);
    }
    else if (type == "MultiPoint" || type == "MultiLineString" || type == "MultiPolygon")
        for (auto const& coordinates : geometry.at("coordinates"))
            visit({{"type", type.substr(5)}, {"coordinates", coordinates}});
    else
        visit(geometry);
}

/** Visit validated geometry coordinates without interpreting property arrays. */
void eachPosition(Json const& geometry, std::function<void(Json const&)> const& visit)
{
    eachGeometryPart(
        geometry,
        [&](Json const& part)
        {
            auto const type = part.at("type").get<std::string>();
            if (type == "Point")
                visit(part.at("coordinates"));
            else if (type == "LineString")
                for (auto const& p : part.at("coordinates"))
                    visit(p);
            else if (type == "Polygon")
                for (auto const& ring : part.at("coordinates"))
                    for (auto const& p : ring)
                        visit(p);
        });
}

/** Clip presentation segments, retaining source coordinates and interpolated height. */
void visibleLineParts(Json const& coordinates, Json& parts)
{
    Json run = Json::array();
    auto flush = [&]
    {
        if (run.size() >= 2)
            parts.push_back({{"type", "LineString"}, {"coordinates", run}});
        run = Json::array();
    };
    for (size_t i = 1; i < coordinates.size(); ++i) {
        auto const& a = coordinates[i - 1];
        auto const& b = coordinates[i];
        double latitude = a[1], delta = b[1].get<double>() - latitude;
        double first = 0, last = 1;
        if (delta == 0) {
            if (std::abs(latitude) > MercatorLatitude) {
                flush();
                continue;
            }
        }
        else {
            double lower = (-MercatorLatitude - latitude) / delta;
            double upper = (MercatorLatitude - latitude) / delta;
            first = std::max(0.0, std::min(lower, upper));
            last = std::min(1.0, std::max(lower, upper));
            if (first >= last) {
                flush();
                continue;
            }
        }
        auto interpolate = [&](double t)
        {
            if (t == 0)
                return a;
            if (t == 1)
                return b;
            Json point = Json::array();
            for (size_t dimension = 0; dimension < std::max(a.size(), b.size()); ++dimension) {
                double from = dimension < a.size() ? a[dimension].get<double>() : 0;
                double to = dimension < b.size() ? b[dimension].get<double>() : 0;
                point.push_back(std::lerp(from, to, t));
            }
            point[1] = std::clamp(point[1].get<double>(), -MercatorLatitude, MercatorLatitude);
            return point;
        };
        auto start = interpolate(first), end = interpolate(last);
        if (!run.empty() && run.back() != start)
            flush();
        if (run.empty())
            run.push_back(start);
        if (run.back() != end)
            run.push_back(end);
        if (last < 1)
            flush();
    }
    flush();
}

/** Serialize a checked model artifact with explicit failure propagation. */
template <typename Model>
void writeModel(Model& model, SharedUint8Array& out)
{
    std::ostringstream stream;
    if (auto result = model.write(stream); !result)
        throw std::runtime_error(result.error().message);
    out.writeToArray(stream.str());
}

/** Reject degenerate or crossing joins without reordering selected file records. */
Json joinedGeometry(std::vector<Json> points)
{
    if (points.size() < 3 || points.size() > 5000)
        invalid("Join", "select between 3 and 5,000 distinct positions");
    std::set<std::pair<double, double>> distinct;
    for (size_t i = 0; i < points.size(); ++i) {
        double x = points[i][0], y = points[i][1];
        if (!distinct.emplace(x, y).second)
            invalid("Join", "selected positions must be distinct");
        if (i) {
            double const previous = points[i - 1][0];
            while (x - previous > 180)
                x -= 360;
            while (x - previous < -180)
                x += 360;
            points[i][0] = x;
        }
    }
    auto cross = [](Json const& a, Json const& b, Json const& c)
    {
        return (b[0].get<double>() - a[0].get<double>()) *
            (c[1].get<double>() - a[1].get<double>()) -
            (b[1].get<double>() - a[1].get<double>()) * (c[0].get<double>() - a[0].get<double>());
    };
    double area = 0;
    for (size_t i = 0; i < points.size(); ++i) {
        auto const& a = points[i];
        auto const& b = points[(i + 1) % points.size()];
        area += a[0].get<double>() * b[1].get<double>() - b[0].get<double>() * a[1].get<double>();
        for (size_t j = i + 2; j < points.size(); ++j) {
            if (i == 0 && j + 1 == points.size())
                continue;
            auto const& c = points[j];
            auto const& d = points[(j + 1) % points.size()];
            if (std::max(a[0].get<double>(), b[0].get<double>()) <
                    std::min(c[0].get<double>(), d[0].get<double>()) ||
                std::max(c[0].get<double>(), d[0].get<double>()) <
                    std::min(a[0].get<double>(), b[0].get<double>()) ||
                std::max(a[1].get<double>(), b[1].get<double>()) <
                    std::min(c[1].get<double>(), d[1].get<double>()) ||
                std::max(c[1].get<double>(), d[1].get<double>()) <
                    std::min(a[1].get<double>(), b[1].get<double>()))
                continue;
            if (cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0)
                invalid("Join", "selected positions form a self-intersecting polygon");
        }
    }
    if (std::abs(area) < 1e-14)
        invalid("Join", "selected positions form a degenerate polygon");
    for (auto& point : points)
        point[0] = std::remainder(point[0].get<double>(), 360.0);
    points.push_back(points.front());
    return {{"type", "Polygon"}, {"coordinates", Json::array({points})}};
}

/** Unknown authoring extensions remain ordinary GeoJSON and are never regenerated. */
bool recognizedAuthoring(Json const& feature)
{
    auto found = feature.find("erdblick:drawing");
    if (found == feature.end() || !found->is_object())
        return false;
    auto version = found->find("version"), kind = found->find("kind");
    if (version == found->end() || !version->is_number_integer() || *version != 2 ||
        kind == found->end() || !kind->is_string())
        return false;
    for (auto known : {"point", "annotation", "polyline", "polygon", "ellipse", "ordinary"})
        if (*kind == known)
            return true;
    return false;
}

/** Only visibility belongs to a feature. The view supplies every formatting option. */
static Json measurementPolicy(Json const& author, Json const& request)
{
    auto const local = author.find("measurements");
    if (local == author.end() || local->empty() || !local->value("enabled", true))
        return {{"enabled", false}};
    auto policy = request.is_object() ?
        request.value("measurementSettings", Json::object()) :
        Json::object();
    policy["enabled"] = true;
    return policy;
}

/** Drop only validated, generated drawing data; ordinary and foreign geometry stay authoritative.
 */
bool compactDrawingFeature(Json& feature)
{
    if (!recognizedAuthoring(feature))
        return false;
    auto& author = feature["erdblick:drawing"];
    bool changed = author.erase("surface") != 0;
    changed = author.erase("unit") != 0 || changed;
    changed = author.erase("showSurfaceTriangles") != 0 || changed;
    if (author.contains("measurements")) {
        const auto visibility = measurementPolicy(author, Json::object());
        changed = author["measurements"] != visibility || changed;
        author["measurements"] = visibility;
    }
    if (author.value("kind", "") != "ordinary") {
        changed = !feature["geometry"].is_null() || changed;
        feature["geometry"] = nullptr;
        changed = feature.erase("bbox") != 0 || changed;
    }
    return changed;
}

/** Compact drawings store authored controls instead of a GeoJSON geometry.
 * Keep curves and ellipses independent of their presentation sampling density. */
Json drawingControlGeometry(Json const& author)
{
    auto const& points = author.at("points");
    if (author["kind"] == "polygon") {
        auto ring = points;
        if (!ring.empty() && ring.front() != ring.back())
            ring.push_back(ring.front());
        return {{"type", "Polygon"}, {"coordinates", Json::array({ring})}};
    }
    if (author["kind"] == "polyline")
        return {{"type", "LineString"}, {"coordinates", points}};
    return {{"type", "MultiPoint"}, {"coordinates", points}};
}

/** Preserve explicit raw geometry corrections, materializing only compact authored boundaries. */
void convertDrawingFeature(Json& feature)
{
    if (!recognizedAuthoring(feature))
        return;
    auto& author = feature["erdblick:drawing"];
    if (author.value("kind", "") != "ordinary" && feature["geometry"].is_null())
        feature["geometry"] = evaluateDrawingShape(author)["geometry"];
    author["kind"] = "ordinary";
    author.erase("points");
    author.erase("curves");
    author.erase("surface");
    feature.erase("bbox");
}

/** Preview, exact fields and pointer edits share closure and linked-height rules. */
void setDrawingValue(Json& feature, std::string const& path, Json const& value)
{
    auto pointer = Json::json_pointer(path);
    auto parent = pointer.parent_pointer(), ring = parent;
    if (feature.contains(parent) && feature.at(parent).is_array() && !feature.at(parent).empty() &&
        feature.at(parent)[0].is_number())
        ring = parent.parent_pointer();
    auto const* oldRing = feature.contains(ring) ? &feature.at(ring) : nullptr;
    bool closed = oldRing && oldRing->is_array() && oldRing->size() >= 4 &&
        oldRing->front().is_array() && oldRing->front() == oldRing->back();
    auto count = closed ? oldRing->size() : 0;
    auto endpoint = closed ? oldRing->front() : Json(nullptr);
    feature[pointer] = value;
    if (recognizedAuthoring(feature) && feature["erdblick:drawing"].value("kind", "") == "ellipse")
    {
        auto& points = feature["erdblick:drawing"]["points"];
        if (points.is_array() && points.size() == 2)
            for (size_t i = 0; i < 2; ++i) {
                auto at = "/erdblick:drawing/points/" + std::to_string(i);
                if ((path == at || path == at + "/2") && points[i].is_array() &&
                    points[i].size() == 3 && points[1 - i].is_array() && points[1 - i].size() == 3)
                    points[1 - i][2] = points[i][2];
            }
    }
    if (closed) {
        auto& changed = feature.at(ring);
        if (changed.size() == count) {
            if (changed.front() != endpoint)
                changed.back() = changed.front();
            else if (changed.back() != endpoint)
                changed.front() = changed.back();
        }
    }
}

/** Normalize only geographic positions, retaining all foreign members and exact integer values. */
std::string canonicalDrawingSource(std::string const& text)
{
    auto root = parseJson(text);
    auto coordinates = [&](auto&& self, Json& value) -> bool
    {
        if (!value.is_array())
            return false;
        if (value.size() >= 2 && value[0].is_number() && value[1].is_number()) {
            if (value.size() == 2) {
                value.push_back(0);
                return true;
            }
            return false;
        }
        bool changed = false;
        for (auto& child : value)
            changed = self(self, child) || changed;
        return changed;
    };
    auto visit = [&](auto&& self, Json& value) -> bool
    {
        if (!value.is_object())
            return false;
        bool changed = false;
        auto type = value.value("type", "");
        if (type == "FeatureCollection")
            for (auto& child : value.at("features"))
                changed = self(self, child) || changed;
        else if (type == "Feature") {
            changed = self(self, value.at("geometry"));
            if (recognizedAuthoring(value)) {
                auto& author = value["erdblick:drawing"];
                changed = normalizeDrawingControls(author) || changed;
            }
        }
        else if (type == "GeometryCollection")
            for (auto& child : value.at("geometries"))
                changed = self(self, child) || changed;
        else if (value.contains("coordinates"))
            changed = coordinates(coordinates, value["coordinates"]);
        // Bboxes describe the same dimensionality as their coordinates. Omit stale XY bounds.
        if (changed)
            value.erase("bbox");
        return changed;
    };
    bool changed = visit(visit, root);
    return changed ? readableJson(root.dump()) : text;
}

Json featureCollection(std::string const& source)
{
    auto root = parseJson(source);
    if (root.value("type", "") != "FeatureCollection") {
        if (root.value("type", "") != "Feature")
            root = {{"type", "Feature"}, {"properties", nullptr}, {"geometry", std::move(root)}};
        root = {{"type", "FeatureCollection"}, {"features", Json::array({std::move(root)})}};
    }
    // Integers up to uint64_t stay exact in native JSON. Larger numeric IDs need a string
    // before reserialization; keep the original source/model intact on this diagnostic.
    for (auto const& feature : root.at("features"))
        if (feature.contains("id") && feature["id"].is_number_float() &&
            std::abs(feature["id"].get<double>()) > 9007199254740991.0)
            invalid(
                "Edit",
                "convert oversized numeric feature IDs to strings in the GeoJSON editor first");
    return root;
}

/** Bind the app's channel DTO to mapget; model validation/evaluation remains authoritative. */
mapget::FeatureLayerFilterRequest filterRequest(Json const& value)
{
    mapget::FeatureLayerFilterRequest result;
    result.filterId_ = value.at("filterId").get<std::string>();
    result.generation_ = value.at("generation").get<uint64_t>();
    for (auto const& raw : value.at("channels")) {
        mapget::FeatureLayerFilterChannel channel;
        channel.channelId_ = raw.at("channelId").get<std::string>();
        auto const scope = raw.value("scope", "feature");
        if (scope == "relation" || raw.contains("relation"))
            invalid("Style", "relation channels are unavailable for virtual drawing sources");
        using Scope = mapget::FeatureLayerFilterScope;
        if (scope == "feature")
            channel.scope_ = Scope::Feature;
        else if (scope == "attribute")
            channel.scope_ = Scope::Attribute;
        else if (scope == "shapepoint")
            channel.scope_ = Scope::ShapePoint;
        else if (scope == "auto")
            channel.scope_ = Scope::Auto;
        else
            invalid("Style", "invalid filter scope");
        channel.rewrite_ = raw.value("rewrite", false);
        channel.featureTypes_ = raw.value("featureTypes", std::vector<std::string>{});
        channel.featureFields_ = raw.value("featureFields", std::vector<std::string>{});
        // Keep local height provenance alongside rendered geometry. Append the
        // projection so style expression slots retain their existing indices.
        if ((scope == "feature" || scope == "auto") && !raw.contains("group"))
            for (auto field : {"attributes.drawing.heightState", "attributes.drawing.snapVertices"})
                if (std::ranges::find(channel.featureFields_, field) ==
                    channel.featureFields_.end())
                    channel.featureFields_.push_back(field);
        channel.entryFields_ = raw.value("entryFields", std::vector<std::string>{});
        channel.geometryTypes_ = raw.value("geometryTypes", uint32_t{0xffffffff});
        if (raw.contains("schemaId"))
            channel.schemaId_ = raw["schemaId"].get<std::string>();
        if (raw.contains("featureFilter"))
            channel.featureFilter_ = raw["featureFilter"].get<std::string>();
        if (raw.contains("entryFilter"))
            channel.entryFilter_ = raw["entryFilter"].get<std::string>();
        if (raw.contains("geometryName") && raw["geometryName"] != "*")
            channel.geometryName_ = raw["geometryName"].get<std::string>();
        if (raw.contains("pointCloudMaxPoints"))
            channel.pointCloudMaxPoints_ = raw["pointCloudMaxPoints"].get<uint32_t>();
        if (raw.contains("group")) {
            auto const& group = raw["group"];
            if (group.at("kind") != "point-grid")
                invalid("Style", "unsupported grouping");
            auto origin = group.value("origin", std::array<double, 3>{0, 0, 0});
            auto cell = group.at("cellSize").get<std::array<double, 3>>();
            channel.group_ = mapget::FeatureLayerPointGridGroup{
                {origin[0], origin[1], origin[2]},
                {cell[0], cell[1], cell[2]}};
        }
        result.channels_.push_back(std::move(channel));
    }
    auto const bindings = value.value("bindings", Json::object());
    for (auto const& item : bindings.items()) {
        auto const& v = item.value();
        if (v.is_null())
            result.bindings_[item.key()] = std::monostate{};
        else if (v.is_boolean())
            result.bindings_[item.key()] = v.get<bool>();
        else if (v.is_number_integer())
            result.bindings_[item.key()] = v.get<int64_t>();
        else if (v.is_number_float())
            result.bindings_[item.key()] = v.get<double>();
        else if (v.is_string())
            result.bindings_[item.key()] = v.get<std::string>();
        else
            invalid("Style", "bindings must be scalar");
    }
    return result;
}
}  // namespace

/** Share the native extension boundary with bounded control readers. */
bool hasDrawingAuthoring(Json const& feature)
{
    return recognizedAuthoring(feature);
}

DrawingSource::DrawingSource(std::string mapId)
{
    auto schema = std::make_shared<mapget::MapSchema>(mapget::MapFormat{"Drawing", "1", {}});
    auto layerSchema = schema->newLayer("Drawing", mapget::LayerType::Features);
    auto properties = schema->newObjectType();
    auto drawing = schema->newObjectType();
    drawing.setOpen(true);
    auto string = schema->newScalarType(simfil::SchemaType::Kind::String);
    auto floating = schema->newScalarType(simfil::SchemaType::Kind::Float);
    auto integer = schema->newScalarType(simfil::SchemaType::Kind::Int);
    for (auto name : {"description", "role", "recordId", "externalId"})
        drawing.addField(name, string);
    for (auto name : {"longitude", "latitude", "heightCm"})
        drawing.addField(name, floating);
    drawing.addField("ordinal", integer);
    properties.addField("drawing", drawing);
    properties.addField("user", schema->newType(simfil::SchemaType::Kind::Any));
    auto feature = layerSchema->newFeature(
        mapget::FeatureTypeInfo::fromJson(
            {{"name", FeatureType},
             {"uniqueIdCompositions",
              Json::array({Json::array({{{"partId", "record"}, {"datatype", "U64"}}})})}}),
        properties);
    auto decoration = schema->newAttribute("drawing-decoration", "DrawingDecoration");
    decoration.addField("text", string);
    decoration.addField("role", string);
    layerSchema->bindAttribute(decoration, FeatureType, "DrawingDecorations", "Decoration");
    layerSchema->setRootSchema(feature.id());
    schema->finalize();
    metadata_.mapId_ = mapId;
    metadata_.stringPoolId_ = mapId;
    metadata_.layers_["Drawing"] = mapget::LayerInfo::fromJson(
        {{"layerId", "Drawing"},
         {"type", "Features"},
         {"partitionKind", "object"},
         {"tileAssociationLevel", 0},
         {"defaultVisible", true}});
    metadata_.setMapSchema(schema);
    strings_ = std::make_shared<mapget::StringPool>(mapId);
    install(R"({"type":"FeatureCollection","features":[]})");
}

std::string drawingFormatJson(std::string const& text)
{
    bool limited = false;
    auto formatted = readableJson(text, &limited);
    return Json{{"text", std::move(formatted)}, {"formatLimited", limited}}.dump();
}

std::string drawingCoordinatesToGeoJson(std::string const& text)
{
    if (text.size() > MaxBytes)
        invalid("File", "maximum supported input is 32 MiB");
    static_cast<void>(Json(text).dump());
    Json result = Json::array();
    size_t begin = text.starts_with("\xef\xbb\xbf") ? 3 : 0;
    size_t line = 1;
    while (begin < text.size()) {
        size_t end = text.find('\n', begin);
        if (end == std::string::npos)
            end = text.size();
        size_t contentEnd = end;
        if (contentEnd > begin && text[contentEnd - 1] == '\r')
            --contentEnd;
        size_t cursor = begin;
        auto skipSpace = [&]
        {
            while (cursor < contentEnd && (text[cursor] == ' ' || text[cursor] == '\t'))
                ++cursor;
        };
        auto token = [&]
        {
            skipSpace();
            auto start = cursor;
            while (cursor < contentEnd && text[cursor] != ' ' && text[cursor] != '\t')
                ++cursor;
            return text.substr(start, cursor - start);
        };
        skipSpace();
        if (cursor < contentEnd) {
            auto path = "Line " + std::to_string(line);
            double longitude = number(token(), path + ", longitude");
            double latitude = number(token(), path + ", latitude");
            skipSpace();
            auto descriptionStart = cursor;
            auto third = token();
            double height = 0;
            if (numericToken(third)) {
                height = number(third, path + ", height");
                skipSpace();
                descriptionStart = cursor;
            }
            if (descriptionStart == contentEnd)
                invalid(path, "a description is required; use \"\" for an empty description");
            std::string description = text.substr(descriptionStart, contentEnd - descriptionStart);
            if (description.front() == '"') {
                auto parsed = parseJson(description);
                if (!parsed.is_string())
                    invalid(path, "quoted description must be a JSON string");
                description = parsed.get<std::string>();
            }
            try {
                position(longitude, latitude, height / 100);
            }
            catch (std::exception const& error) {
                invalid(path, error.what());
            }
            result.push_back(
                {{"type", "Feature"},
                 {"geometry",
                  {{"type", "Point"}, {"coordinates", {longitude, latitude, height / 100}}}},
                 {"properties", {{"description", description}}}});
            if (result.size() > MaxRows)
                invalid(path, "document exceeds 100,000 entries");
        }
        begin = end + 1;
        ++line;
    }
    return readableJson(
        Json{{"type", "FeatureCollection"}, {"features", std::move(result)}}.dump());
}

template <class Visit>
static Json geometryBounds(Visit visit)
{
    Json bounds = nullptr;
    std::vector<std::pair<double, double>> intervals;
    double south = 90, north = -90, minHeight = std::numeric_limits<double>::infinity(),
           maxHeight = -minHeight;
    bool projectionLimited = false;
    std::function<void(Json const&)> collect = [&](Json const& geometry)
    {
        if (geometry.is_null())
            return;
        auto type = geometry.at("type").get<std::string>();
        auto path = [&](Json const& points)
        {
            for (size_t i = 1; i < points.size(); ++i) {
                double a = points[i - 1][0], b = points[i][0];
                intervals.emplace_back(std::min(a, b), std::max(a, b));
            }
        };
        if (type == "Point")
            intervals.emplace_back(geometry["coordinates"][0], geometry["coordinates"][0]);
        else if (type == "LineString")
            path(geometry["coordinates"]);
        else
            for (auto const& ring : geometry["coordinates"])
                path(ring);
    };
    visit(
        [&](Json const& geometry)
        {
            eachGeometryPart(geometry, collect);
            eachPosition(
                geometry,
                [&](Json const& p)
                {
                    double lat = p[1], height = p.size() > 2 ? p[2].get<double>() : 0;
                    minHeight = std::min(minHeight, height);
                    maxHeight = std::max(maxHeight, height);
                    south = std::min(south, lat);
                    north = std::max(north, lat);
                    projectionLimited |= std::abs(lat) > MercatorLatitude;
                });
        });
    if (!intervals.empty()) {
        // Search only gaps not traversed by a segment. Ordinary GeoJSON may span
        // 340 degrees, whereas authored dateline paths have explicitly split parts.
        std::ranges::sort(intervals);
        std::vector<std::pair<double, double>> merged;
        for (auto const& interval : intervals) {
            if (merged.empty() || interval.first > merged.back().second)
                merged.push_back(interval);
            else
                merged.back().second = std::max(merged.back().second, interval.second);
        }
        double gap = -1, west = merged.front().first, east = merged.back().second;
        for (size_t i = 0; i < merged.size(); ++i) {
            auto const next = i + 1 == merged.size() ?
                merged.front().first + 360 :
                merged[i + 1].first;
            if (next - merged[i].second > gap) {
                gap = next - merged[i].second;
                west = next > 180 ? next - 360 : next;
                east = west + 360 - gap;
            }
        }
        if (gap == 0) {
            west = -180;
            east = 180;
        }
        bounds = {west, south, east, north};
    }
    return {
        {"bounds", bounds},
        {"heightBounds",
         std::isfinite(minHeight) ? Json::array({minHeight, maxHeight}) : Json(nullptr)},
        {"projectionLimited", projectionLimited}};
}

/** Fit metadata is derived once per accepted object, including physical mesh interiors. */
static Json drawingPresentation(Json const& geometry, std::vector<mapget::Point> const& mesh)
{
    return geometryBounds(
        [&](auto const& consume)
        {
            consume(geometry);
            for (auto const& point : mesh)
                consume(Json{{"type", "Point"}, {"coordinates", {point.x, point.y, point.z}}});
        });
}

std::vector<DrawingSource::Row> DrawingSource::parseGeoJson(
    std::string const& text,
    std::string* compactSource,
    std::vector<uint64_t> const& identities,
    Json& stats) const
{
    stats = {
        {"evaluatedObjects", 0},
        {"reusedObjects", 0},
        {"evaluatedSegments", 0},
        {"reusedSegments", 0},
        {"evaluatedSurfaces", 0}};
    auto root = parseJson(text);
    if (!root.is_object())
        invalid("GeoJSON", "root must be an object");
    if (root.contains("crs"))
        invalid("GeoJSON", "legacy CRS is unsupported; convert to WGS84 GeoJSON");
    auto const type = root.value("type", "");
    Json features;
    if (type == "FeatureCollection")
        features = root.at("features");
    else if (type == "Feature")
        features = Json::array({root});
    else
        features =
            Json::array({{{"type", "Feature"}, {"properties", nullptr}, {"geometry", root}}});
    if (!features.is_array() || features.size() > MaxRows)
        invalid("GeoJSON", "features must be an array of at most 100,000 entries");
    std::vector<Row> result;
    size_t vertices = 0, renderedVertices = 0;
    bool compacted = false;
    std::map<uint64_t, Row const*> byId;
    std::map<std::string, Row const*> byObject;
    for (auto const& row : rows_) {
        byId.emplace(row.id, &row);
        if (row.feature.contains("erdblick:object") && row.feature["erdblick:object"].is_string())
            byObject.emplace(row.feature["erdblick:object"].get<std::string>(), &row);
    }
    for (size_t index = 0; index < features.size(); ++index) {
        auto& feature = features[index];
        auto path = "/features/" + std::to_string(index);
        if (!feature.is_object() || feature.value("type", "") != "Feature" ||
            !feature.contains("geometry"))
            invalid(path, "expected a Feature with a geometry member");
        if (feature.contains("crs"))
            invalid(path, "legacy CRS is unsupported");
        auto props = feature.value("properties", Json(nullptr));
        if (!props.is_null() && !props.is_object())
            invalid(path + "/properties", "expected an object or null");
        validateProperties(props, path + "/properties");
        Json parts = Json::array();
        geometryParts(feature["geometry"], parts, vertices, path + "/geometry");
        Row row;
        row.generatedJoin = feature.contains(GeneratedMember) && feature[GeneratedMember] == "join";
        row.properties = props;
        const bool recognized = recognizedAuthoring(feature);
        row.recognized = recognized;
        auto author = recognized ?
            feature["erdblick:drawing"] :
            Json{{"version", 2}, {"kind", "ordinary"}};
        const bool authored = author.value("kind", "") != "ordinary";
        auto key = drawingShapeKey(author, authored ? Json(nullptr) : feature["geometry"]);
        Row const* previous = index < rows_.size() ? &rows_[index] : nullptr;
        if (index < identities.size() && byId.contains(identities[index]))
            previous = byId.at(identities[index]);
        else if (feature.contains("erdblick:object") && feature["erdblick:object"].is_string()) {
            auto found = byObject.find(feature["erdblick:object"].get<std::string>());
            previous = found == byObject.end() ? nullptr : found->second;
        }
        if (previous && previous->derived->key == key) {
            row.derived = previous->derived;
            stats["reusedObjects"] = stats["reusedObjects"].get<size_t>() + 1;
        }
        else {
            row.derived = std::make_shared<Derived>();
            auto& data = *row.derived;
            data.key = std::move(key);
            data.authored = authored;
            data.session = previous && previous->derived->session ?
                std::make_shared<DrawingShapeSession>(*previous->derived->session) :
                std::make_shared<DrawingShapeSession>();
            data.shape =
                data.session->accepted(author, authored ? Json(nullptr) : feature["geometry"]);
            // Recognition changes presentation while preserving the cached numeric surface and the
            // ordinary import's fill.
            data.mesh = drawingSurfaceMesh(data.shape->at("surface"));
            data.presentation = drawingPresentation(row.geometry(), data.mesh);
            eachPosition(
                row.geometry(),
                [&](Json const& p)
                {
                    position(p[0], p[1], p.size() > 2 ? p[2].get<double>() : 0);
                    ++data.vertices;
                });
            stats["evaluatedObjects"] = stats["evaluatedObjects"].get<size_t>() + 1;
            for (auto name : {"evaluatedSegments", "reusedSegments"})
                stats[name] = stats[name].get<size_t>() + data.session->stats()[name].get<size_t>();
            if (row.surface().is_object())
                stats["evaluatedSurfaces"] = stats["evaluatedSurfaces"].get<size_t>() + 1;
        }
        renderedVertices += row.derived->vertices;
        if (renderedVertices > MaxVertices)
            invalid(path, "maximum supported rendered geometry is 1,000,000 vertices");
        auto geometryType = authored ?
            row.geometry().value("type", "") :
            feature["geometry"].is_object() ?
            feature["geometry"].value("type", "") :
            "";
        row.feature = feature;
        if (recognized) {
            if (!feature["geometry"].is_null() &&
                row.derived->shape->at("geometry") != feature["geometry"])
                invalid(
                    path,
                    "Sampled geometry differs from its drawing controls. Update the controls, or "
                    "convert to ordinary geometry before editing coordinates.");
            row.metrics = row.derived->shape->at("metrics");
            if (row.surface().is_object() && row.surface().value("reason", "") == "" &&
                row.derived->mesh.empty())
                row.metrics["warning"] =
                    "Surface fill unavailable at this extent or latitude. The physical area and "
                    "XYZ boundary are retained.";
            if (author.contains("surface") && author["surface"] != row.surface())
                invalid(
                    path,
                    "Surface samples or connectivity differ from the authoring controls. Use "
                    "structured geometry edits to regenerate them.");
        }
        else {
            row.decorations = Json::array();
            row.metrics = row.derived->shape->at("metrics");
        }
        compacted = compactDrawingFeature(feature) || compacted;
        row.feature = feature;
        std::string description;
        if (props.is_object()) {
            for (auto key : {"name", "description"}) {
                if (props.contains(key) && props[key].is_string() &&
                    !props[key].get_ref<std::string const&>().empty())
                {
                    description = props[key].get<std::string>();
                    break;
                }
            }
        }
        auto const role = props.is_object() && props.contains("role") && props["role"].is_string() ?
            props["role"].get<std::string>() :
            "imported";
        row.value = {
            {"description", description},
            {"role", role},
            {"geometryType", geometryType},
            {"position", nullptr}};
        if (feature.contains("id")) {
            if (!feature["id"].is_string() && !feature["id"].is_number())
                invalid(path + "/id", "expected a string or number");
            row.value["externalId"] = feature["id"].dump();
        }
        size_t withHeight = 0, withoutHeight = 0;
        eachPosition(
            row.geometry(),
            [&](Json const& p)
            {
                if (row.value["position"].is_null())
                    row.value["position"] = p;
                if (p.size() >= 3)
                    ++withHeight;
                else
                    ++withoutHeight;
            });
        row.value["vertexCount"] = withHeight + withoutHeight;
        row.value["heightState"] = withHeight ? (withoutHeight ? "mixed" : "present") : "absent";
        if (geometryType == "Point" && !row.value["position"].is_null()) {
            auto const& p = row.value["position"];
            row.value["longitude"] = p[0];
            row.value["latitude"] = p[1];
            row.value["heightCm"] = (p.size() == 3 ? p[2].get<double>() : 0) * 100;
        }
        if (recognizedAuthoring(feature)) {
            auto const& author = feature["erdblick:drawing"];
            row.value["kind"] = author.value("kind", "ordinary");
            row.value["measurements"] = author.value("measurements", Json::object());
        }
        row.value["visible"] = !feature.value("erdblick:hidden", false);
        row.identity = feature.contains("erdblick:object") &&
                feature["erdblick:object"].is_string() ?
            "object:" + feature["erdblick:object"].get<std::string>() :
            feature.contains("id") ?
            "id:" + feature["id"].dump() :
            geometryType == "Point" ?
            "point:" + row.geometry().dump() :
            feature.dump();
        result.push_back(std::move(row));
    }
    if (compacted && compactSource) {
        if (type == "FeatureCollection")
            root["features"] = std::move(features);
        else if (type == "Feature")
            root = std::move(features.front());
        root.erase("bbox");
        *compactSource = readableJson(root.dump());
    }
    return result;
}

nlohmann::json const& DrawingSource::groundShape(Row const& row) const
{
    if (!row.derived->ground) {
        row.derived->groundSession = std::make_shared<DrawingShapeSession>();
        auto author = recognizedAuthoring(row.feature) ?
            row.feature["erdblick:drawing"] :
            Json{{"version", 2}, {"kind", "ordinary"}};
        row.derived->ground = row.derived->groundSession->accepted(
            author,
            row.derived->authored ? Json(nullptr) : row.feature["geometry"],
            "ground");
    }
    return *row.derived->ground;
}

mapget::PartitionFeatureLayer::Ptr
DrawingSource::materialize(std::vector<Row> const& rows, Json const& viewport, bool sourceVertices) const
{
    auto layer = std::make_shared<mapget::PartitionFeatureLayer>(
        mapget::PartitionId::object(0),
        metadata_.stringPoolId_,
        metadata_.mapId_,
        metadata_.layers_.at("Drawing"),
        strings_);
    // mapget stores float offsets and the GPU scales meter offsets at the anchor
    // latitude. A document can span continents. Keep the rendered subset local to
    // this camera so elevated strokes, WGS84 labels and edit handles agree.
    mapget::Point anchor{0, 0, 0};
    bool anchored = viewport.contains("camPosLon") && viewport.contains("camPosLat");
    if (anchored)
        anchor = {viewport.at("camPosLon"), viewport.at("camPosLat"), 0};
    // Options affect the view model only. The canonical model used for inspection
    // and vertex picks must never acquire duplicate rings or a different ordinal.
    const bool fill = sourceVertices || !viewport.is_object() || viewport.value("drawingPolygonFill", true);
    Json features = Json::array();
    for (auto const& row : rows) {
        if (!anchored)
            eachPosition(
                row.geometry(),
                [&](Json const& p)
                {
                    if (!anchored) {
                        anchor = {p[0], p[1], p.size() == 3 ? p[2].get<double>() : 0};
                        anchored = true;
                    }
                });
        // A 3D surface already supplies its own triangulated fill. Planar
        // polygons use the original rings, including any holes, for both paints.
        const bool surface = !sourceVertices && !row.surface().is_null();
        const bool outlines = !sourceVertices && viewport.is_object() ?
            viewport.value("drawingPolygonOutlines", surface) : surface;
        Json displayParts = Json::array();
        if (row.value.value("visible", true)) {
            // The display path is geodesically resampled. Only source positions
            // have stable point indices, including for multi-part GeoJSON.
            Json controls;
            auto const* geometry = &row.geometry();
            if (sourceVertices && row.derived->authored && row.feature.contains("erdblick:drawing")) {
                controls = drawingControlGeometry(row.feature.at("erdblick:drawing"));
                geometry = &controls;
            }
            else if (sourceVertices && row.feature.contains("geometry"))
                geometry = &row.feature.at("geometry");
            eachGeometryPart(*geometry, [&](Json const& g)
            {
                auto const type = g.at("type").get<std::string>();
                bool limited = false;
                eachPosition(
                    g,
                    [&](Json const& p) { limited |= std::abs(p[1].get<double>()) > MercatorLatitude; });
                if (type == "Polygon") {
                    // Never invent a filled closure across a clipped edge.
                    if (fill && !surface && !limited)
                        displayParts.push_back(g);
                    if (outlines && (surface || !limited)) {
                        for (auto const& ring : g.at("coordinates")) {
                            if (limited)
                                visibleLineParts(ring, displayParts);
                            else
                                displayParts.push_back({{"type", "LineString"}, {"coordinates", ring}});
                        }
                    }
                }
                else if (!limited)
                    displayParts.push_back(g);
                else if (type == "LineString")
                    visibleLineParts(g.at("coordinates"), displayParts);
            });
        }
        Json display = displayParts.empty() ?
            Json(nullptr) :
            displayParts.size() == 1 ?
            displayParts[0] :
            Json{{"type", "GeometryCollection"}, {"geometries", displayParts}};
        features.push_back(
            {{"type", "Feature"},
             {"typeId", FeatureType},
             {"record", row.id},
             {"geometry", display},
             {"properties", Json::object()}});
    }
    layer->setGeometryAnchor(anchor);
    layer->fromJson(
        {{"type", "FeatureCollection"}, {"features", std::move(features)}},
        mapget::GeoJsonImportOptions{false, std::string(FeatureType), false});
    const Json emptyAuthor = Json::object();
    for (size_t i = 0; i < rows.size(); ++i) {
        auto const& row = rows[i];
        auto const& author = row.recognized && row.feature.contains("erdblick:drawing") ?
            row.feature.at("erdblick:drawing") : emptyAuthor;
        auto policy = author.empty() ? row.decorationSettings : measurementPolicy(author, viewport);
        if (!sourceVertices && row.value.value("visible", true) && !row.surface().is_null()) {
            auto const& points = row.derived->mesh;
            if (fill && !points.empty()) {
                auto geometry =
                    layer->at(i)->geom()->newGeometry(mapget::GeomType::Mesh, points.size());
                for (auto const& point : points)
                    geometry->append(point);
            }
            if (!points.empty() && policy.is_object() && policy.value("enabled", false) &&
                policy.value("showSurfaceTriangles", false)) {
                if (row.derived->edges.empty())
                    row.derived->edges = drawingSurfaceEdges(row.surface());
                for (auto const& edge : row.derived->edges) {
                    auto line =
                        layer->at(i)->geom()->newGeometry(mapget::GeomType::Line, edge.size());
                    line->setName("drawing-surface-edge");
                    for (auto const& p : edge)
                        line->append(p);
                }
            }
        }
        auto drawing = row.value;
        if (row.derived->authored && row.feature.contains("erdblick:drawing"))
            drawing["snapVertices"] =
                row.feature["erdblick:drawing"].value("points", Json::array());
        drawing["recordId"] = std::to_string(row.id);
        drawing["ordinal"] = i + 1;
        // No mapget or simfil tagged JSON conventions apply to user property values.
        for (auto const& [key, value] : std::array<std::pair<std::string, Json>, 2>{
                 {{"drawing", drawing}, {"user", row.properties}}})
        {
            auto added = layer->at(i)->attributes()->addField(key, plainJson(value, *layer));
            if (!added)
                throw std::runtime_error(added.error().message);
        }
        bool ground = viewport.is_object() &&
            viewport.value("measurementBasis", "physical") == "ground";
        if (!row.value.value("visible", true))
            continue;
        // Preview rows already carry their evaluated labels. Accepted rows reuse
        // both numeric bases across cameras and refresh only the formatted labels.
        Json markers;
        if (!author.empty()) {
            const bool enabled = policy["enabled"];
            if (enabled && policy.value("ticks", false)) {
                if (ground)
                    groundShape(row);
                auto const& paths = ground ? row.derived->groundSession->markerPaths() : row.markerPaths();
                markers = drawingMarkerDecorations(paths, {{"measurements", policy}}, viewport);
            }
            policy["ticks"] = false;
            if (row.decorationSettings != policy) {
                Json display = {{"kind", author.at("kind")}, {"measurements", policy},
                                {"unit", policy.value("unit", "meters")}};
                if (author.at("kind") == "annotation")
                    display = author;
                const Json absent;
                row.decorations = drawingShapeDisplay(
                    *row.derived->shape, display, nullptr,
                    enabled && policy.value("ground", true) ? groundShape(row) : absent)["decorations"];
                row.decorationSettings = std::move(policy);
            }
        }
        if (!row.decorations.empty() || !markers.is_null()) {
            auto attributes = layer->at(i)->attributeLayers()->newLayer("DrawingDecorations");
            Json decorations = row.decorations;
            if (!markers.is_null())
                for (auto& marker : markers["decorations"])
                    decorations.push_back(std::move(marker));
            for (auto const& decoration : decorations) {
                auto attr = attributes->newAttribute("Decoration");
                for (auto key : {"text", "role", "fontSize"}) {
                    auto result = attr->addField(key, plainJson(decoration.at(key), *layer));
                    if (!result)
                        throw std::runtime_error(result.error().message);
                }
                auto line = decoration.contains("line");
                auto geom = layer->newGeometry(
                    line ? mapget::GeomType::Line : mapget::GeomType::Points,
                    line ? 2 : 1);
                if (line)
                    for (auto const& p : decoration["line"])
                        geom->append({p[0], p[1], p[2]});
                else {
                    auto const& p = decoration.at("position");
                    geom->append({p[0], p[1], p[2]});
                }
                attr->validity()->newGeometry(geom);
            }
        }
    }
    return layer;
}

std::string DrawingSource::install(
    std::string const& text,
    std::vector<uint64_t> const& identities,
    bool preservePreviousIds)
{
    if (text.size() > MaxBytes)
        invalid("File", "maximum supported input is 32 MiB");
    static_cast<void>(Json(text).dump());  // Reject invalid UTF-8 before publishing a model.
    auto canonical = canonicalDrawingSource(text);
    Json stats;
    auto candidate = parseGeoJson(canonical, &canonical, identities, stats);
    std::map<std::string, std::vector<uint64_t>> previous;
    std::map<std::string, size_t> counts;
    for (auto const& row : rows_)
        previous[row.identity].push_back(row.id);
    for (auto const& row : candidate)
        ++counts[row.identity];
    auto next = nextId_;
    std::map<std::string, size_t> occurrences;
    for (size_t i = 0; i < candidate.size(); ++i) {
        auto& row = candidate[i];
        auto const old = previous.find(row.identity);
        row.id = i < identities.size() && identities[i] ?
            identities[i] :
            old != previous.end() && old->second.size() == 1 && counts[row.identity] == 1 ?
            old->second.front() :
            row.identity.starts_with("object:") && objectIdentities_.contains(row.identity) &&
                counts[row.identity] == 1 ?
            objectIdentities_.at(row.identity) :
            legacyIdentities_.contains(row.identity) &&
                legacyIdentities_.at(row.identity).size() == counts[row.identity] ?
            legacyIdentities_.at(row.identity)[occurrences[row.identity]] :
            next++;
        ++occurrences[row.identity];
        next = std::max(next, row.id + 1);
    }
    auto model = materialize(candidate);
    std::map<std::string, uint64_t> objects;
    for (auto const& row : candidate)
        if (row.identity.starts_with("object:") && counts[row.identity] == 1)
            objects[row.identity] = row.id;
    if (!preservePreviousIds)
        previous.clear();
    Prepared value{
        revision_,
        next,
        std::move(canonical),
        std::move(candidate),
        std::move(model),
        std::move(objects),
        std::move(previous),
        std::move(stats)};
    if (staging_) {
        prepared_ = std::move(value);
        return describe();
    }
    prepared_.reset();
    return publish(std::move(value));
}

std::string DrawingSource::publish(Prepared candidate)
{
    if (candidate.revision != revision_)
        invalid("Edit", "stale prepared revision");
    // Archive pre-extension identities only after commit, so cancellation consumes no IDs.
    for (auto const& [identity, ids] : candidate.previous)
        if (!identity.starts_with("object:"))
            legacyIdentities_[identity] = ids;
    for (auto const& [identity, id] : candidate.objects)
        objectIdentities_[identity] = id;
    source_ = std::move(candidate.text);
    rows_ = std::move(candidate.rows);
    model_ = std::move(candidate.model);
    nextId_ = candidate.nextId;
    evaluationStats_ = std::move(candidate.stats);
    ++revision_;
    return describe();
}

void DrawingSource::stage(std::string const& text)
{
    auto request = parseJson(text);
    prepared_.reset();
    staging_ = true;
    try {
        auto type = request.at("type").get<std::string>();
        if (type == "objects")
            editObjects(request.at("request").dump());
        else if (type == "replace") {
            if (request.contains("checkpoint"))
                restore(request.at("text"), request.at("checkpoint"));
            else
                replace(request.at("text").get<std::string>());
        }
        else if (type == "description")
            editDescription(request.at("id"), request.at("description"));
        else if (type == "append")
            append(request.at("longitude"), request.at("latitude"), request.at("description"));
        else if (type == "join")
            join(request.at("ids").dump());
        else
            invalid("Edit", "unsupported staged operation");
        staging_ = false;
    }
    catch (...) {
        staging_ = false;
        prepared_.reset();
        throw;
    }
}

std::string DrawingSource::commitStage()
{
    if (!prepared_)
        invalid("Edit", "prepared operation no longer exists");
    auto value = std::move(*prepared_);
    prepared_.reset();
    return publish(std::move(value));
}

void DrawingSource::cancelStage()
{
    prepared_.reset();
}

std::string DrawingSource::replace(std::string const& text)
{
    return install(text);
}

std::string DrawingSource::preview(std::string const& text)
{
    if (text.size() > MaxBytes)
        invalid("Preview", "maximum supported input is 32 MiB");
    auto request = parseJson(text);
    auto feature = request.value("feature", Json(nullptr));
    if (feature.is_object() && request.contains("edit")) {
        auto path = request["edit"].at("path").get<std::string>();
        if (!path.starts_with("/geometry/") && !path.starts_with("/erdblick:drawing/"))
            invalid("Preview", "edit must target a geometry control");
        // A preview may move an existing control, never create a new address.
        feature.at(Json::json_pointer(path));
        setDrawingValue(feature, path, request["edit"].at("position"));
    }
    // Imported coordinates are previewed without installing authoring metadata in the document.
    auto author = feature.is_object() ?
        (hasDrawingAuthoring(feature) ?
             feature.at("erdblick:drawing") :
             Json{{"version", 2}, {"kind", "ordinary"}}) :
        request.at("authoring");
    if (!author.is_object() || author.value("version", 0) != 2)
        invalid("Preview", "expected version 2 XYZ authoring");
    auto ordinary = feature.is_object() ? feature.value("geometry", Json(nullptr)) : Json(nullptr);
    if (!feature.is_object() && request.contains("strokeToleranceMeters"))
        author = filterDrawingStroke(std::move(author), request.at("strokeToleranceMeters"));
    bool visible = request.value("visible", false), tail = false;
    auto kind = author.value("kind", "ordinary");
    auto points = author.value("points", Json::array());
    if (!feature.is_object() && request.contains("cursor") && !request["cursor"].is_null() &&
        !points.empty())
    {
        auto const& cursor = request["cursor"];
        auto const& last = points.back();
        bool same = cursor[0] == last[0] && cursor[1] == last[1] &&
            (cursor.size() > 2 ? cursor[2].get<double>() : 0.0) ==
                (last.size() > 2 ? last[2].get<double>() : 0.0);
        if (!same && (kind != "ellipse" || points.size() < 2)) {
            points.push_back(cursor);
            tail = true;
        }
    }
    author["points"] = points;
    if (!feature.is_object() && kind == "polygon" && points.size() < 3)
        author["kind"] = "polyline";
    auto minimum = kind == "point" || kind == "annotation" ? 1u : 2u;
    Json evaluated = {
        {"geometry", nullptr},
        {"decorations", Json::array()},
        {"metrics",
         {{"lengthMeters", 0},
          {"perimeterMeters", 0},
          {"areaSquareMeters", nullptr},
          {"anglesDegrees", Json::array()}}},
        {"stats",
         {{"evaluatedSegments", 0}, {"reusedSegments", 0}, {"presentationLimited", false}}}};
    auto policy = measurementPolicy(author, request);
    if (kind == "ordinary" || points.size() >= minimum) {
        const auto tolerance = request.value("toleranceMeters", 0.02);
        const bool tailOnly = tail && author["kind"] == "polyline";
        const bool groundTicks = request.value("measurementBasis", "physical") == "ground";
        // Evaluate each basis without formatting it separately. The shared display
        // pass uses the active session's cached path for intervals, just like saved rows.
        author.erase("measurements");
        evaluated =
            previewSession_.evaluate(author, ordinary, tolerance, tailOnly, visible, "physical");
        Json ground = nullptr;
        if (groundTicks || (policy.value("enabled", false) && policy.value("ground", true)))
            ground = previewGroundSession_
                         .evaluate(author, ordinary, tolerance, tailOnly, visible, "ground");
        author["measurements"] = policy;
        author["unit"] = policy.value("unit", "meters");
        auto const& session = groundTicks ? previewGroundSession_ : previewSession_;
        auto display = drawingShapeDisplay(
            evaluated, author,
            policy.value("ticks", false) ? session.markerPaths() : evaluated["markerPaths"], ground);
        evaluated["decorations"] = std::move(display["decorations"]);
        if (groundTicks)
            evaluated["metrics"] = ground["metrics"];
    }
    else {
        previewSession_.clear();
        previewGroundSession_.clear();
    }
    auto metrics = std::move(evaluated["metrics"]);
    metrics["measurementBasis"] = request.value("measurementBasis", "physical");
    metrics["tailMeters"] = tail ? metrics.value("lastSegmentMeters", 0.0) : 0.0;
    metrics.erase("lastSegmentMeters");
    // Only the last vertex angle is needed by the live readout. Full object metrics remain
    // available on the authoritative document, never copied through the pointer channel.
    if (metrics["anglesDegrees"].size() > 1)
        metrics["anglesDegrees"] = Json::array({metrics["anglesDegrees"].back()});
    std::vector<Row> rows;
    if (visible && !evaluated["geometry"].is_null()) {
        Row row;
        row.id = 1;
        Json parts = Json::array();
        size_t vertices = 0;
        row.derived = std::make_shared<Derived>();
        row.derived->authored = true;
        row.recognized = true;
        evaluated["surface"] = evaluated.value("surface", Json(nullptr));
        row.derived->mesh = drawingSurfaceMesh(evaluated["surface"]);
        auto const& surface = evaluated["surface"];
        if (surface.is_object() && surface.value("reason", "") == "" && row.derived->mesh.empty())
            metrics["warning"] =
                "Surface fill unavailable at this extent or latitude. The physical area and XYZ "
                "boundary are retained.";
        geometryParts(
            surface.is_null() ?
                evaluated["geometry"] :
                drawingSurfaceOutline(evaluated["geometry"]),
            parts,
            vertices,
            "/preview");
        auto previewGeometry = parts.empty() ?
            Json(nullptr) :
            parts.size() == 1 ?
            std::move(parts.front()) :
            Json{{"type", "GeometryCollection"}, {"geometries", std::move(parts)}};
        row.derived->shape = std::make_shared<Json const>(Json{
            {"geometry", std::move(previewGeometry)},
            {"surface", surface},
            {"markerPaths", Json::array()}});
        row.properties = feature.is_object() ?
            feature.value("properties", Json::object()) :
            Json::object();
        if (!row.properties.is_object())
            row.properties = Json::object();
        row.properties["color"] = request.at("color");
        row.properties["preview"] = true;
        row.properties["role"] = "cursor-segment";
        row.decorations = std::move(evaluated["decorations"]);
        row.decorationSettings = std::move(policy);
        row.metrics = metrics;
        row.derived->ground = std::make_shared<Json const>(Json{{"metrics", metrics}});
        row.feature =
            {{"type", "Feature"}, {"geometry", row.geometry()}, {"properties", row.properties}};
        row.value = {
            {"description", ""},
            {"role", "cursor-segment"},
            {"geometryType", row.geometry().is_null() ? "" : row.geometry().value("type", "")},
            {"position", nullptr},
            {"visible", true}};
        eachPosition(
            row.geometry(),
            [&](Json const& p)
            {
                if (row.value["position"].is_null())
                    row.value["position"] = p;
            });
        row.value["vertexCount"] = vertices;
        rows.push_back(std::move(row));
    }
    auto model = materialize(rows);
    rows_ = std::move(rows);
    model_ = std::move(model);
    ++revision_;
    return Json{
        {"summary", Json::parse(describe())},
        {"metrics", std::move(metrics)},
        {"stats", std::move(evaluated["stats"])}}
        .dump();
}

std::string DrawingSource::source() const
{
    return source_;
}

std::string DrawingSource::exportGeoJson(bool completeGeometry) const
{
    if (!completeGeometry)
        return source_;
    auto root = parseJson(source_);
    auto const type = root.value("type", "");
    for (size_t i = 0; i < rows_.size(); ++i) {
        auto const& row = rows_[i];
        if (!recognizedAuthoring(row.feature) ||
            row.feature["erdblick:drawing"].value("kind", "") == "ordinary")
            continue;
        auto& feature = type == "FeatureCollection" ? root["features"][i] : root;
        feature["geometry"] = row.geometry();
    }
    auto text = root.dump() + "\n";
    if (text.size() > MaxBytes)
        invalid(
            "Export",
            "complete geometry exceeds 32 MiB; export compact drawing controls instead");
    return text;
}

std::string DrawingSource::checkpoint() const
{
    Json ids = Json::array();
    for (auto const& row : rows_)
        ids.push_back(std::to_string(row.id));
    Json known = Json::object();
    for (auto const& [identity, id] : objectIdentities_)
        known[identity] = std::to_string(id);
    return Json{
        {"ids", ids},
        {"nextId", std::to_string(nextId_)},
        {"objects", known},
        {"legacy", legacyIdentities_}}
        .dump();
}

std::string DrawingSource::restore(std::string const& text, std::string const& checkpointText)
{
    if (!staging_ && (revision_ != 1 || !rows_.empty()))
        invalid("Recovery", "requires a fresh source owner or a staged checkpoint rollback");
    if (text.size() > MaxBytes)
        invalid("Recovery", "maximum supported input is 32 MiB");
    static_cast<void>(Json(text).dump());
    auto state = parseJson(checkpointText);
    auto parseId = [](Json const& value) -> uint64_t
    {
        auto const string = value.get<std::string>();
        if (string.empty() || string.find_first_not_of("0123456789") != std::string::npos)
            invalid("Recovery", "invalid record identity");
        size_t consumed = 0;
        auto result = std::stoull(string, &consumed);
        if (!result || consumed != string.size())
            invalid("Recovery", "invalid record identity");
        return result;
    };
    auto const next = parseId(state.at("nextId"));
    std::vector<uint64_t> ids;
    std::set<uint64_t> unique;
    for (auto const& value : state.at("ids")) {
        auto const id = parseId(value);
        if (id >= next || !unique.insert(id).second)
            invalid("Recovery", "invalid identity watermark");
        ids.push_back(id);
    }
    // Check the row count before installation; failed recovery must publish nothing.
    auto const count = featureCollection(text)["features"].size();
    if (ids.size() != count)
        invalid("Recovery", "record count does not match checkpoint");
    std::map<std::string, uint64_t> restored;
    auto knownObjects = state.value("objects", Json::object());
    for (auto const& item : knownObjects.items()) {
        auto id = parseId(item.value());
        if (!item.key().starts_with("object:") || id >= next)
            invalid("Recovery", "invalid object identity");
        restored[item.key()] = id;
    }
    auto legacy = state.value("legacy", std::map<std::string, std::vector<uint64_t>>{});
    for (auto const& [identity, archivedIds] : legacy) {
        if (identity.empty() || archivedIds.empty())
            invalid("Recovery", "invalid legacy identity");
        for (auto id : archivedIds)
            if (!id || id >= next)
                invalid("Recovery", "invalid legacy identity watermark");
    }
    auto result = install(text, ids);
    // A rollback restores row identities through the normal atomic publication.
    // Keep the live owner's revision, ID watermark and history archives monotonic.
    if (staging_)
        return result;
    legacyIdentities_ = std::move(legacy);
    objectIdentities_.insert(restored.begin(), restored.end());
    nextId_ = next;
    return result;
}

std::string DrawingSource::describe() const
{
    auto bounds = geometryBounds(
        [&](auto const& consume)
        {
            for (auto const& row : rows_)
                consume(row.geometry());
        });
    return Json{
        {"revision", revision_},
        {"rowCount", rows_.size()},
        {"bounds", bounds["bounds"]},
        {"evaluationStats", evaluationStats_},
        {"projectionLimited", bounds["projectionLimited"]},
        {"metadata", metadata_.toJson()},
        {"missingColorCount",
         std::ranges::count_if(
             rows_,
             [](Row const& row)
             {
                 if (!row.properties.is_object() || !row.properties.contains("color"))
                     return true;
                 auto const& color = row.properties["color"];
                 // Simfil's `or` falls back only for null/false. In particular,
                 // packed RGBA zero is an explicit transparent object color;
                 // invalid declared colors must keep their normal diagnostics.
                 return color.is_null() || color == false;
             })},
        {"joined", std::ranges::any_of(rows_, [](Row const& row) { return row.generatedJoin; })}}
        .dump();
}

std::string DrawingSource::rows(uint32_t offset, uint32_t count) const
{
    Json values = Json::array();
    auto const end = std::min(rows_.size(), size_t(offset) + std::min(count, uint32_t{1000}));
    for (size_t index = offset; index < end; ++index) {
        auto value = rows_[index].value;
        value["id"] = std::to_string(rows_[index].id);
        value["featureId"] = std::string(FeatureType) + "." + std::to_string(rows_[index].id);
        value["ordinal"] = index + 1;
        values.push_back(std::move(value));
    }
    return values.dump();
}

std::string DrawingSource::editDescription(std::string const& id, std::string const& description)
{
    auto const found =
        std::ranges::find_if(rows_, [&](Row const& row) { return std::to_string(row.id) == id; });
    if (found == rows_.end())
        invalid("Edit", "record no longer exists");
    auto root = featureCollection(source_);
    auto& properties = root["features"][std::distance(rows_.begin(), found)]["properties"];
    if (properties.is_null())
        properties = Json::object();
    properties["description"] = description;
    std::vector<uint64_t> ids;
    for (auto const& row : rows_)
        ids.push_back(row.id);
    return install(readableJson(root.dump()), ids);
}

std::string DrawingSource::object(std::string const& id, std::string const& measurementBasis) const
{
    auto found =
        std::ranges::find_if(rows_, [&](Row const& row) { return std::to_string(row.id) == id; });
    if (found == rows_.end())
        invalid("Object", "record no longer exists");
    if (measurementBasis != "ground" && measurementBasis != "physical" &&
        measurementBasis != "both")
        invalid("Read", "Unknown measurement basis");
    Json result = {
        {"revision", revision_},
        {"id", id},
        {"feature", found->feature},
        {"measurementBasis", measurementBasis},
        {"metrics",
         measurementBasis == "both" ?
             Json(nullptr) :
             measurementBasis == "ground" ?
             groundShape(*found)["metrics"] :
             found->metrics},
        {"presentation", found->derived->presentation}};
    if (measurementBasis == "both")
        result["metricsByBasis"] = {
            {"ground", groundShape(*found)["metrics"]},
            {"physical", found->metrics}};
    return result.dump();
}

std::string DrawingSource::branch(std::string const& text) const
{
    auto request = parseJson(text);
    auto id = request.at("id").get<std::string>();
    if (request.contains("revision") && request.at("revision").get<uint32_t>() != revision_)
        invalid("Read", "stale document revision");
    auto found = std::ranges::find_if(
        rows_,
        [&](Row const& row)
        {
            return request.contains("identity") ?
                row.feature.value("erdblick:object", "") ==
                    request.at("identity").get<std::string>() :
                std::to_string(row.id) == id;
        });
    if (found == rows_.end())
        invalid("Object", "record no longer exists");
    id = std::to_string(found->id);
    if (request.value("controls", false)) {
        auto page = drawingControlPage(found->feature, request);
        page["id"] = id;
        page["revision"] = revision_;
        if (request.value("measurements", false)) {
            auto& tags = page["measurementTags"] = Json::array();
            auto& warnings = page["measurementWarnings"] = Json::array();
            // A feature's visibility controls map decorations only. Helpers use the
            // global settings even for plain imports and hidden measurement layers.
            auto const policy = request.value("measurementSettings", Json::object());
            auto const unit = policy.value("unit", "meters");
            bool aggregate = request.value("targetPath", "").empty();
            for (bool ground : {false, true}) {
                if (!policy.value(ground ? "ground" : "physical", true))
                    continue;
                auto const& shape = ground ? groundShape(*found) : *found->derived->shape;
                auto const& metrics = ground ? shape["metrics"] : found->metrics;
                std::string prefix = ground ? "2D" : "3D";
                if (aggregate) {
                    appendDrawingTotals(tags, metrics, policy, unit, prefix, true);
                    if (policy.value("area", false) && metrics.contains("warning") &&
                        metrics["availability"]["area"]["reason"] != "not_polygon" &&
                        std::ranges::find(warnings, metrics["warning"]) == warnings.end())
                        warnings.push_back(metrics["warning"]);
                }
                for (auto& row : page["entries"]) {
                    if (row.contains("angleIndex") && policy.value("angles", false)) {
                        auto const& angles = metrics["anglesDegrees"];
                        auto index = row["angleIndex"].get<size_t>();
                        if (index < angles.size() && angles[index].is_number())
                            row["measurementTags"].push_back({
                                {"key", prefix + " angle"}, {"value", drawingAngleLabel(angles[index])}});
                    }
                    // Authored paths emit their logical segments first, before angle labels.
                    if (row.contains("curve") && policy.value("distances", false) &&
                        metrics["lengthMeters"].is_number()) {
                        auto index = row["curve"]["index"].get<size_t>();
                        auto const& labels = shape["labelValues"];
                        if (index < labels.size() && labels[index]["kind"] == "distance")
                            row["measurementTags"].push_back({
                                {"key", prefix + " length"},
                                {"value", drawingMeasurementLabel(labels[index]["value"], unit)}});
                    }
                }
            }
            for (auto& row : page["entries"])
                row.erase("angleIndex");
        }
        return page.dump();
    }
    auto path = request.value("path", "");
    if (path.size() > 4096)
        invalid("Read", "branch path exceeds 4096 bytes");
    auto pointer = Json::json_pointer(path);
    if (!found->feature.contains(pointer))
        invalid("Read", "branch no longer exists");
    auto const& value = found->feature.at(pointer);
    auto offset = request.value("offset", size_t{0});
    auto count = std::clamp(request.value("count", size_t{50}), size_t{1}, size_t{100});
    auto describeValue = [](Json const& item, std::string const& itemPath, std::string const& key)
    {
        Json result{{"key", key}, {"path", itemPath}, {"type", item.type_name()}};
        if (item.is_structured())
            result["size"] = item.size();
        else {
            auto exact = item.dump();
            // Exact lexemes avoid rounding foreign 64-bit IDs in the JavaScript reader.
            if (exact.size() <= 8192)
                result["text"] = exact;
            else {
                result["size"] = exact.size();
                result["limited"] = true;
            }
        }
        return result;
    };
    auto result = describeValue(value, path, "");
    result["id"] = id;
    result["revision"] = revision_;
    result["entries"] = Json::array();
    result["nextOffset"] = nullptr;
    size_t index = 0, bytes = 0;
    if (value.is_structured())
        for (auto it = value.begin(); it != value.end(); ++it, ++index) {
            if (index < offset)
                continue;
            auto key = value.is_array() ? std::to_string(index) : it.key();
            auto child = pointer / key;
            auto entry = describeValue(it.value(), child.to_string(), key);
            auto length = entry.dump().size();
            if (result["entries"].size() >= count || bytes + length > 65536) {
                result["nextOffset"] = index;
                break;
            }
            result["entries"].push_back(std::move(entry));
            bytes += length;
        }
    if (path.empty()) {
        auto basis = request.value("measurementBasis", "physical");
        if (basis != "ground" && basis != "physical" && basis != "both")
            invalid("Read", "Unknown measurement basis");
        auto const& basisMetrics = basis == "ground" ?
            groundShape(*found)["metrics"] :
            found->metrics;
        auto feature = Json{
            {"type", "Feature"},
            {"properties", Json::object()},
            {"geometry",
             found->value.value("geometryType", "").empty() ?
                 Json(nullptr) :
                 Json{{"type", found->value["geometryType"]}}}};
        for (auto const* key : {"name", "description", "color"})
            if (found->properties.is_object() && found->properties.contains(key) &&
                found->properties[key].is_string() &&
                found->properties[key].get_ref<std::string const&>().size() <= 4096)
                feature["properties"][key] = found->properties[key];
        if (recognizedAuthoring(found->feature)) {
            auto const& author = found->feature["erdblick:drawing"];
            Json controls = Json::object();
            for (auto const* key :
                 {"version",
                  "kind",
                  "surfaceModel",
                  "text",
                  "fontSize",
                  "measurements"})
                if (author.contains(key) && author[key].dump().size() <= 8192)
                    controls[key] = author[key];
            feature["erdblick:drawing"] = controls;
            result["controlCount"] = author.value("points", Json::array()).size();
            result["curveSegments"] = Json::array();
            if (author.contains("curves")) {
                result["curveCount"] = author["curves"].size();
                for (auto const& item : author["curves"].items()) {
                    if (result["curveSegments"].size() >= 100)
                        break;
                    result["curveSegments"].push_back(item.key());
                }
            }
        }
        if (request.value("editing", false)) {
            // Interactive editing transfers controls, never the sampled geometry of an authored
            // shape.
            auto const authored = recognizedAuthoring(found->feature) &&
                found->feature["erdblick:drawing"].contains("points");
            if (authored) {
                auto const& author = found->feature["erdblick:drawing"];
                auto controls = author["points"].size();
                if (author.contains("curves"))
                    for (auto const& curve : author["curves"])
                        controls += curve.size();
                if (controls > 10000)
                    invalid("Edit", "more than 10,000 handles; use the paged coordinate helper");
                feature["erdblick:drawing"]["points"] = author["points"];
                if (author.contains("curves"))
                    feature["erdblick:drawing"]["curves"] = author["curves"];
                feature["geometry"] = nullptr;
            }
            else {
                if (found->value.value("vertexCount", size_t{0}) > 10000)
                    invalid("Edit", "more than 10,000 handles; use the paged coordinate helper");
                feature["geometry"] = found->feature["geometry"];
            }
            if (feature.dump().size() > 1048576)
                invalid("Edit", "handle data exceeds 1 MiB; use the paged coordinate helper");
        }
        auto boundedMetrics = [](Json const& input)
        {
            Json result = input;
            if (result.is_object() && result.contains("anglesDegrees")) {
                auto& angles = result["anglesDegrees"];
                result["angleCount"] = angles.size();
                if (angles.size() > 100)
                    angles.erase(angles.begin() + 100, angles.end());
            }
            return result;
        };
        result["object"] = {
            {"id", id},
            {"revision", revision_},
            {"feature", feature},
            {"metrics", basis == "both" ? Json(nullptr) : boundedMetrics(basisMetrics)},
            {"measurementBasis", basis},
            {"presentation", found->derived->presentation}};
        if (basis == "both")
            result["object"]["metricsByBasis"] = {
                {"ground", boundedMetrics(groundShape(*found)["metrics"])},
                {"physical", boundedMetrics(found->metrics)}};
        if (request.value("editing", false)) {
            result["object"]["handles"] = drawingControlHandles(found->feature);
            if (result["object"].dump().size() > 1048576)
                invalid("Edit", "handle data exceeds 1 MiB; use the paged coordinate helper");
        }
        result["row"] = found->value;
        result["row"]["id"] = id;
        result["row"]["ordinal"] = std::distance(rows_.begin(), found) + 1;
        result["row"]["featureId"] = std::string(FeatureType) + "." + id;
    }
    return result.dump();
}

std::string drawingToOrdinary(std::string const& text)
{
    auto root = featureCollection(text);
    for (auto& feature : root["features"])
        convertDrawingFeature(feature);
    root.erase("bbox");
    auto result = root.dump() + "\n";
    if (result.size() > MaxBytes)
        invalid("Convert", "complete geometry exceeds 32 MiB");
    return readableJson(result);
}

std::string DrawingSource::editObjects(std::string const& text)
{
    auto request = parseJson(text);
    if (request.at("revision").get<uint32_t>() != revision_)
        invalid("Edit", "stale document revision");
    auto const& operations = request.at("operations");
    if (!operations.is_array() || operations.empty() || operations.size() > 1000)
        invalid("Edit", "expected 1–1000 operations");
    auto root = featureCollection(source_);
    std::vector<uint64_t> ids;
    for (auto const& row : rows_)
        ids.push_back(row.id);
    auto insertedId = nextId_;
    for (size_t i = 0; i < ids.size(); ++i)
        if (!root["features"][i].contains("erdblick:object"))
            root["features"][i]["erdblick:object"] = metadata_.mapId_ + ":" +
                std::to_string(ids[i]);
    for (auto const& operation : operations) {
        auto type = operation.at("type").get<std::string>();
        if (type == "insert") {
            auto feature = operation.at("feature");
            if (operation.contains("strokeToleranceMeters"))
                feature["erdblick:drawing"] = filterDrawingStroke(
                    feature.at("erdblick:drawing"),
                    operation.at("strokeToleranceMeters"));
            if (recognizedAuthoring(feature))
                compactDrawingFeature(feature);
            if (!feature.contains("erdblick:object"))
                feature["erdblick:object"] = metadata_.mapId_ + ":" + std::to_string(insertedId);
            root["features"].push_back(feature);
            ids.push_back(insertedId++);
            continue;
        }
        auto wanted = operation.at("id").get<std::string>();
        auto found = std::ranges::find_if(
            ids,
            [&](uint64_t id) { return id && std::to_string(id) == wanted; });
        if (found == ids.end())
            invalid("Edit", "record no longer exists");
        auto index = std::distance(ids.begin(), found);
        if (type == "delete") {
            root["features"].erase(index);
            ids.erase(found);
            continue;
        }
        auto& feature = root["features"][index];
        if (type == "convert") {
            convertDrawingFeature(feature);
        }
        else if (type == "author") {
            if (feature.contains("erdblick:drawing") && !recognizedAuthoring(feature))
                invalid(
                    "Edit",
                    "Unrecognized drawing metadata. Remove it explicitly in Advanced before "
                    "enabling authoring or measurements.");
            if (!feature.contains("erdblick:drawing")) {
                feature["erdblick:drawing"] = {{"version", 2}, {"kind", "ordinary"}};
            }
            feature["erdblick:drawing"].merge_patch(operation.at("value"));
            // A complete control sequence also replaces its segment-indexed curve map.
            // Merge-patching an empty map would retain curves on removed endpoints.
            if (operation.at("value").contains("points") &&
                operation.at("value").contains("curves"))
                feature["erdblick:drawing"]["curves"] = operation["value"]["curves"];
            if (operation.contains("strokeToleranceMeters"))
                feature["erdblick:drawing"] = filterDrawingStroke(
                    feature["erdblick:drawing"],
                    operation.at("strokeToleranceMeters"));
        }
        else if (type == "height") {
            double meters = operation.at("meters");
            if (!std::isfinite(meters))
                invalid("Height", "expected finite ellipsoidal meters");
            auto fill = [&](auto&& self, Json& value) -> void
            {
                if (!value.is_array())
                    return;
                if (value.size() >= 2 && value[0].is_number() && value[1].is_number()) {
                    if (value.size() == 2)
                        value.push_back(meters);
                    return;
                }
                for (auto& child : value)
                    self(self, child);
            };
            std::function<void(Json&)> geometry = [&](Json& g)
            {
                if (g.is_null())
                    return;
                if (g.value("type", "") == "GeometryCollection")
                    for (auto& child : g["geometries"])
                        geometry(child);
                else
                    fill(fill, g["coordinates"]);
            };
            if (recognizedAuthoring(feature) &&
                feature["erdblick:drawing"].value("kind", "") != "ordinary")
            {
                fill(fill, feature["erdblick:drawing"]["points"]);
                if (feature["erdblick:drawing"].contains("curves"))
                    for (auto& controls : feature["erdblick:drawing"]["curves"].items())
                        fill(fill, controls.value());
            }
            else
                geometry(feature["geometry"]);
        }
        else if (
            type == "curve" ||
            ((type == "insertVertex" || type == "deleteVertex") &&
             operation.at("path") == "/erdblick:drawing/points"))
        {
            if (!recognizedAuthoring(feature))
                invalid("Edit", "Select an authored object first.");
            feature["erdblick:drawing"] =
                editDrawingControls(feature["erdblick:drawing"], operation);
        }
        else if (type == "visibility")
            feature["erdblick:hidden"] = !operation.at("visible").get<bool>();
        else if (
            type == "set" || type == "setExact" || type == "remove" || type == "insertVertex" ||
            type == "deleteVertex")
        {
            auto path = operation.at("path").get<std::string>();
            if (!((path == "/properties" || path.starts_with("/properties/")) ||
                  (path == "/geometry" || path.starts_with("/geometry/")) ||
                  path.starts_with("/erdblick:drawing/")))
                invalid("Edit", "path must address properties, geometry or authoring");
            auto pointer = Json::json_pointer(path);
            if (type == "set" || type == "setExact") {
                setDrawingValue(
                    feature,
                    path,
                    type == "setExact" ?
                        parseJson(operation.at("text").get<std::string>()) :
                        operation.at("value"));
            }
            else if (type == "remove")
                feature = feature.patch(Json::array({{{"op", "remove"}, {"path", path}}}));
            else {
                auto& vertices = feature.at(pointer);
                auto vertex = operation.at("index").get<size_t>();
                if (!vertices.is_array() || vertex >= vertices.size())
                    invalid("Vertex", "index outside the selected part/ring");
                bool closed = vertices.size() >= 4 && vertices.front() == vertices.back();
                if (closed)
                    vertices.erase(vertices.size() - 1);
                if (vertex >= vertices.size())
                    vertex = 0;
                if (type == "insertVertex") {
                    if (operation.contains("value"))
                        vertices.insert(vertices.begin() + vertex, operation.at("value"));
                    else {
                        if (vertex + 1 >= vertices.size() && !closed)
                            invalid("Vertex", "Choose a segment before inserting.");
                        auto const a = vertices[vertex],
                                   b = vertices[(vertex + 1) % vertices.size()];
                        auto middle = Json::array();
                        for (size_t axis = 0; axis < std::min(a.size(), b.size()); ++axis)
                            middle.push_back((a[axis].get<double>() + b[axis].get<double>()) / 2);
                        vertices.insert(vertices.begin() + vertex + 1, middle);
                    }
                }
                else
                    vertices.erase(vertex);
                if (closed && !vertices.empty())
                    vertices.push_back(vertices.front());
            }
        }
        else
            invalid("Edit", "unknown object operation");
        feature.erase("bbox");
        if (recognizedAuthoring(feature) && !operation.value("preserveGeometry", false)) {
            compactDrawingFeature(feature);
        }
    }
    root.erase("bbox");
    return install(readableJson(root.dump()), ids, true);
}

std::string DrawingSource::append(double longitude, double latitude, std::string const& description)
{
    position(longitude, latitude);
    auto root = featureCollection(source_);
    root.erase("bbox");
    root["features"].push_back(
        {{"type", "Feature"},
         {"geometry", {{"type", "Point"}, {"coordinates", {longitude, latitude, 0}}}},
         {"properties", {{"description", description}}}});
    std::vector<uint64_t> ids;
    for (auto const& row : rows_)
        ids.push_back(row.id);
    return install(readableJson(root.dump()), ids);
}

std::string DrawingSource::join(std::string const& ids)
{
    auto values = parseJson(ids).get<std::vector<std::string>>();
    std::vector<Json> points;
    for (auto const& row : rows_)
        if (std::ranges::find(values, std::to_string(row.id)) != values.end()) {
            if (row.value["geometryType"] != "Point" || row.geometry().is_null())
                invalid("Join", "select point features only");
            points.push_back(row.geometry()["coordinates"]);
        }
    if (points.size() != values.size())
        invalid("Join", "selection includes missing or duplicate records");
    auto root = featureCollection(source_);
    auto features = Json::array();
    std::vector<uint64_t> identities;
    for (size_t index = 0; index < rows_.size(); ++index) {
        if (rows_[index].generatedJoin)
            continue;
        features.push_back(root["features"][index]);
        identities.push_back(rows_[index].id);
    }
    if (!points.empty())
        features.push_back(
            {{"type", "Feature"},
             {std::string(GeneratedMember), "join"},
             {"geometry", joinedGeometry(points)},
             {"properties", {{"description", "Joined positions"}, {"role", "join"}}}});
    root["features"] = std::move(features);
    root.erase("bbox");
    return install(readableJson(root.dump()), identities);
}

void DrawingSource::schema(SharedUint8Array& out) const
{
    writeModel(*metadata_.mapSchema_, out);
}

void DrawingSource::dictionary(SharedUint8Array& out) const
{
    std::ostringstream stream;
    if (auto result = strings_->write(stream, 0); !result)
        throw std::runtime_error(result.error().message);
    out.writeToArray(stream.str());
}

void DrawingSource::filter(std::string const& request, SharedUint8Array& out) const
{
    auto json = parseJson(request);
    auto native = filterRequest(json);
    std::vector<mapget::FeatureLayerFilterRoot> roots;
    for (auto const& root : json.value("roots", Json::array())) {
        mapget::FeatureLayerFilterRoot exact;
        exact.partitionId_ = model_->partitionId();
        exact.canonicalFeatureId_ = root.at("featureId").get<std::string>();
        exact.requestOrdinal_ = roots.size();
        roots.push_back(std::move(exact));
    }
    auto viewport = json.value("drawingViewport", Json::object());
    if (json.contains("bindings")) {
        for (auto const* key : {"drawingPolygonOutlines", "drawingPolygonFill"})
            if (auto option = json["bindings"].find(key); option != json["bindings"].end())
                viewport[key] = option->get<bool>();
    }
    const bool sourceVertices = std::ranges::all_of(native.channels_, [](auto const& channel) {
        return channel.scope_ == mapget::FeatureLayerFilterScope::ShapePoint;
    });
    auto viewModel = viewport.empty() && !sourceVertices ? model_ :
        materialize(rows_, viewport, sourceVertices);
    auto result = native.filterSource(*viewModel, true, roots);
    if (!result)
        throw std::runtime_error(result.error().message);
    if (!result->pointGroupMembers_.empty()) {
        auto completion = native.completePointGroups(*result->layer_, result->pointGroupMembers_);
        if (!completion)
            throw std::runtime_error(completion.error().message);
    }
    writeModel(*result->layer_, out);
}

void DrawingSource::snapshot(std::string const& ids, SharedUint8Array& out) const
{
    auto layer = std::make_shared<mapget::PartitionFeatureLayer>(
        mapget::PartitionId::object(0),
        metadata_.stringPoolId_,
        metadata_.mapId_,
        metadata_.layers_.at("Drawing"),
        strings_);
    layer->setGeometryAnchor(model_->geometryAnchor());
    mapget::PartitionFeatureLayer::CloneCache cache;
    for (auto const& id : parseJson(ids)) {
        auto feature = model_->find(id.get<std::string>());
        if (feature) {
            auto parts = feature->id()->keyValuePairs();
            layer->clone(cache, model_, *feature, feature->id()->typeId(), parts);
        }
    }
    writeModel(*layer, out);
}

}  // namespace erdblick
