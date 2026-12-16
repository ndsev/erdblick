#include "erdblick/drawing.h"
#include <algorithm>
#include <functional>
#include <stdexcept>

namespace erdblick
{
namespace
{
using Json = nlohmann::json;

/** Preserve exact coordinate lexemes while supplying numeric projection coordinates. */
Json coordinateField(Json const& position, std::string const& path, std::string const& label)
{
    Json values = Json::array();
    for (auto const& value : position)
        values.push_back(value.dump());
    return {{"path", path}, {"label", label}, {"position", position}, {"values", values}};
}

/** Construct the single canonical target for one ordinary or authored coordinate. */
Json vertexRow(Json const& position, std::string const& path, std::string const& label)
{
    return {
        {"kind", "vertex"},
        {"path", path},
        {"label", label},
        {"position", position},
        {"fields", Json::array({coordinateField(position, path, label)})},
        {"targets", Json::array({{{"kind", "vertex"}, {"path", path}, {"position", position}}})}};
}

/** Visit semantic controls without retaining a second feature-sized representation. */
bool visitControls(Json const& feature, std::function<bool(Json)> const& visit)
{
    // The evaluator keeps a dense angle array, including nulls for degenerate corners.
    size_t angleIndex = 0;
    auto author = feature.find("erdblick:drawing");
    const bool authored = hasDrawingAuthoring(feature) && author->contains("points") &&
        author->value("kind", "") != "ordinary";
    if (authored) {
        auto const& points = author->at("points");
        auto kind = author->value("kind", "");
        if (kind == "annotation") {
            auto row = vertexRow(points.at(0), "/erdblick:drawing/points/0", "Anchor");
            row["kind"] = "annotation";
            row["path"] = "/erdblick:drawing/text";
            row["label"] = "Label";
            row["text"] = author->value("text", "");
            row["targets"] = Json::array(
                {{{"kind", "annotation"},
                  {"path", row["path"]},
                  {"position", points[0]},
                  {"coordinatePath", "/erdblick:drawing/points/0"}}});
            return visit(std::move(row));
        }
        for (size_t i = 0; i < points.size(); ++i) {
            auto path = "/erdblick:drawing/points/" + std::to_string(i);
            auto row = vertexRow(
                points[i],
                path,
                kind == "ellipse" ?
                    (i == 0 ? "Center" : "Radius handle") :
                    "Vertex " + std::to_string(i + 1));
            if (kind == "ellipse") {
                auto peers =
                    Json::array({"/erdblick:drawing/points/" + std::to_string(1 - i) + "/2"});
                row["fields"][0]["altitudePeers"] = peers;
                row["targets"][0]["altitudePeers"] = peers;
            }
            if (kind == "polyline" || kind == "polygon")
                row["vertexEdit"] = {{"path", "/erdblick:drawing/points"}, {"index", i}};
            if (kind == "polygon" || (kind == "polyline" && i > 0 && i + 1 < points.size()))
                row["angleIndex"] = angleIndex++;
            if (!visit(std::move(row)))
                return false;
            if (kind != "polyline" && kind != "polygon")
                continue;
            if (i >= drawingPathSegmentCount(*author))
                continue;
            auto edge = drawingPathSegment(*author, i);
            auto segment = "segment/" + std::to_string(i);
            Json fields = Json::array(),
                 targets = Json::array(
                     {{{"kind", "segment"},
                       {"path", segment},
                       {"position", edge["position"]},
                       {"endpoints", Json::array({edge["start"], edge["end"]})}}});
            if (edge["curved"] == true)
                for (size_t c = 0; c < 2; ++c) {
                    auto controlPath = "/erdblick:drawing/curves/" + std::to_string(i) + "/" +
                        std::to_string(c);
                    auto const& point = author->at("curves").at(std::to_string(i)).at(c);
                    fields.push_back(
                        coordinateField(point, controlPath, "Control " + std::to_string(c + 1)));
                    targets.push_back(
                        {{"kind", "curve"},
                         {"path", controlPath},
                         {"position", point},
                         {"endpoints", Json::array({edge["start"], edge["end"]})}});
                }
            if (!visit(
                    {{"kind", "segment"},
                     {"path", segment},
                     {"label", "Edge " + std::to_string(i + 1)},
                     {"position", edge["position"]},
                     {"fields", fields},
                     {"targets", targets},
                     {"curve", {{"index", i}, {"enabled", edge["curved"]}}}}))
                return false;
        }
        return true;
    }
    std::function<bool(Json const&, std::string const&, std::string const&)> geometry;
    geometry = [&](Json const& g, std::string const& path, std::string const& label)
    {
        if (g.is_null())
            return true;
        const auto type = g.value("type", "");
        if (type == "GeometryCollection") {
            size_t i = 0;
            for (auto const& part : g.at("geometries")) {
                if (!geometry(
                        part,
                        path + "/geometries/" + std::to_string(i),
                        label + "Part " + std::to_string(i + 1) + " · "))
                    return false;
                ++i;
            }
            return true;
        }
        auto const& coords = g.at("coordinates");
        auto base = path + "/coordinates";
        if (type == "Point")
            return visit(vertexRow(coords, base, label + "Point"));
        auto part =
            [&](Json const& points, std::string const& at, std::string const& name, bool ring)
        {
            auto count = points.size() - (ring && !points.empty() ? 1 : 0);
            for (size_t i = 0; i < count; ++i) {
                auto row = vertexRow(
                    points[i],
                    at + "/" + std::to_string(i),
                    name + "Vertex " + std::to_string(i + 1));
                if (type != "MultiPoint")
                    row["vertexEdit"] = {{"path", at}, {"index", i}};
                if (type != "MultiPoint" && (ring || (i > 0 && i + 1 < count)))
                    row["angleIndex"] = angleIndex++;
                if (ring && i == 0)
                    row["aliases"] = Json::array({at + "/" + std::to_string(count)});
                if (!visit(std::move(row)))
                    return false;
            }
            return true;
        };
        if (type == "LineString" || type == "MultiPoint")
            return part(coords, base, label, false);
        for (size_t i = 0; i < coords.size(); ++i) {
            if (type == "MultiPolygon") {
                for (size_t j = 0; j < coords[i].size(); ++j)
                    if (!part(
                            coords[i][j],
                            base + "/" + std::to_string(i) + "/" + std::to_string(j),
                            label + "Polygon " + std::to_string(i + 1) + " · Ring " +
                                std::to_string(j + 1) + " · ",
                            true))
                        return false;
            }
            else if (
                !part(
                    coords[i],
                    base + "/" + std::to_string(i),
                    label + (type == "Polygon" ? "Ring " : "Part ") + std::to_string(i + 1) + " · ",
                    type == "Polygon"))
                return false;
        }
        return true;
    };
    return geometry(feature.at("geometry"), "/geometry", "");
}
}  // namespace

/** Page requested controls within a byte budget covering the complete response envelope. */
nlohmann::json drawingControlPage(Json const& feature, Json const& request)
{
    const auto offset = request.value("offset", size_t{0});
    const auto count = std::clamp(request.value("count", size_t{50}), size_t{1}, size_t{100});
    const auto target = request.value("targetPath", "");
    if (target.size() > 4096)
        throw std::invalid_argument("Control path exceeds 4096 bytes.");
    auto author = feature.find("erdblick:drawing");
    auto kind = hasDrawingAuthoring(feature) ? author->value("kind", "ordinary") : "ordinary";
    Json result = {
        {"entries", Json::array()},
        {"nextOffset", nullptr},
        {"kind", kind},
        {"geometryType", feature["geometry"].is_object() ? feature["geometry"].value("type", "") : ""},
        {"curves", kind == "polyline" || kind == "polygon"},
        {"id", request.at("id")},
        {"revision", request.value("revision", 0)}};
    if (auto properties = feature.find("properties");
        properties != feature.end() && properties->is_object())
    {
        for (auto key : {"name", "description"}) {
            auto text = properties->find(key);
            if (text == properties->end() || !text->is_string())
                continue;
            auto const& value = text->get_ref<std::string const&>();
            size_t length = std::min(value.size(), size_t{256});
            while (length < value.size() && length &&
                   (static_cast<unsigned char>(value[length]) & 0xc0) == 0x80)
                --length;
            result["name"] = value.substr(0, length) + (length < value.size() ? "…" : "");
            break;
        }
    }
    // Reserve the bounded totals and warnings added by DrawingSource::branch.
    size_t index = 0, bytes = result.dump().size() + (request.value("measurements", false) ? 2048 : 128);
    bool matched = false;
    visitControls(
        feature,
        [&](Json row)
        {
            const auto ordinal = index++;
            if (!target.empty()) {
                bool matches = row["path"] == target;
                for (auto const& item : row["targets"])
                    matches = matches || item["path"] == target;
                for (auto const& alias : row.value("aliases", Json::array()))
                    matches = matches || alias == target;
                if (!matches)
                    return true;
                matched = true;
            }
            else if (ordinal < offset)
                return true;
            // Reserve room for two formatted projection tags per returned control.
            bool measured = request.value("measurements", false);
            if (!measured)
                row.erase("angleIndex");
            const auto size = row.dump().size() + 1 + (measured ? 384 : 0);
            if (result["entries"].size() >= count || bytes + size > 65536) {
                result["nextOffset"] = ordinal;
                return false;
            }
            bytes += size;
            result["entries"].push_back(std::move(row));
            return target.empty();
        });
    if (!target.empty() && !matched)
        throw std::invalid_argument("The selected control no longer exists.");
    return result;
}

/** Full primary-object handles stay bounded; secondary helpers use individual control pages. */
nlohmann::json drawingControlHandles(Json const& feature)
{
    Json handles = Json::array();
    size_t bytes = 0;
    visitControls(
        feature,
        [&](Json row)
        {
            for (auto const& target : row["targets"]) {
                bytes += target.dump().size();
                if (handles.size() >= 10000 || bytes > 1048576)
                    throw std::invalid_argument(
                        "More than 10,000 handles or 1 MiB; use the paged coordinate helper.");
                handles.push_back(target);
            }
            return true;
        });
    return handles;
}
}  // namespace erdblick
