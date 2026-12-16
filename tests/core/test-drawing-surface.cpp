#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>
#include "erdblick/drawing.h"
#include "drawing-fixtures.h"
#include "erdblick/drawing-surface.h"
#include "erdblick/geo/point-conversion.h"

using namespace erdblick;
using erdblick::test::DrawingFrame;
using Json = nlohmann::json;
namespace
{
/** Meter-exact local fixtures, independent of the surface implementation. */
Json point(double x, double y, double z = 0)
{
    auto origin = wgsToCartesian<glm::dvec3>({0, 0, 125});
    auto p = cartesianToWgs<glm::dvec3>(origin + glm::dvec3{z, x, y});
    return Json::array({p.x, p.y, p.z});
}
Json author(Json points)
{
    return {
        {"version", 2},
        {"kind", "polygon"},
        {"points", points},
        {"measurements", {{"area", true}}}};
}
}  // namespace

TEST_CASE(
    "Warped surface retains XYZ and one accepted physical triangulation",
    "[drawing][drawing-surface]")
{
    Json ring = {point(0, 0), point(10, 0), point(10, 10, 5), point(0, 10), point(0, 0)};
    auto surface = drawingSurface(Json::array({Json::array({ring})}));
    REQUIRE(surface["reason"] == "");
    REQUIRE(surface["triangles"].size() == 6);
    for (size_t i = 0; i < 4; ++i)
        CHECK(surface["points"][i] == ring[i]);
    double area = drawingSurfaceArea(surface);
    auto diagonalAC = 100 * std::sqrt(1.25), diagonalBD = 50 + 50 * std::sqrt(1.5);
    CHECK((std::abs(area - diagonalAC) < 1e-5 || std::abs(area - diagonalBD) < 1e-5));
    CHECK(std::abs(diagonalAC - diagonalBD) > .5);
    CHECK(drawingSurface(Json::array({Json::array({ring})})) == surface);
    auto mesh = drawingSurfaceMesh(surface);
    REQUIRE(mesh.size() >= 6);
    double renderedArea = 0;
    for (size_t i = 0; i < mesh.size(); i += 3) {
        auto a = wgsToCartesian<glm::dvec3>(mesh[i]), b = wgsToCartesian<glm::dvec3>(mesh[i + 1]),
             c = wgsToCartesian<glm::dvec3>(mesh[i + 2]);
        renderedArea += glm::length(glm::cross(b - a, c - a)) * .5;
    }
    CHECK(renderedArea == Catch::Approx(area).margin(1e-5));
    CHECK(drawingSurfaceEdges(surface).size() == 5);
}

TEST_CASE(
    "Free polygon source round trips surface controls and native mesh identity",
    "[drawing][drawing-surface]")
{
    auto controls = author({point(0, 0), point(20, 0, 2), point(20, 20, 8), point(0, 20, 1)});
    DrawingSource source("free-surface");
    source.editObjects(Json{
        {"revision", 1},
        {"operations",
         Json::array(
             {{{"type", "insert"},
               {"feature",
                {{"type", "Feature"},
                 {"geometry", nullptr},
                 {"properties", Json::object()},
                 {"erdblick:drawing", controls}}}}})}}
                           .dump());
    auto root = Json::parse(source.source()), saved = root["features"][0]["erdblick:drawing"];
    CHECK(saved["points"] == controls["points"]);
    CHECK_FALSE(saved.contains("surface"));
    CHECK(root["features"][0]["geometry"].is_null());
    auto id = Json::parse(source.rows(0, 1))[0]["id"].get<std::string>();
    auto metrics = Json::parse(source.object(id))["metrics"];
    CHECK(metrics["areaSquareMeters"].is_number());
    bool mesh = false;
    source.model()->at(0)->geom()->forEachGeometry(
        [&](auto const& geometry)
        {
            mesh |= geometry->geomType() == mapget::GeomType::Mesh;
            return true;
        });
    CHECK(mesh);
    auto text = source.source();
    source.replace(text);
    CHECK_FALSE(
        Json::parse(source.source())["features"][0]["erdblick:drawing"].contains("surface"));
    CHECK(Json::parse(source.object(id))["metrics"] == metrics);
    root["features"][0]["erdblick:drawing"]["surface"] = evaluateDrawingShape(controls)["surface"];
    root["features"][0]["erdblick:drawing"]["surface"]["triangles"][0] = 100000;
    CHECK_THROWS(source.replace(root.dump()));
    CHECK(source.source() == text);
}

TEST_CASE(
    "Vertical and holed surfaces have physical areas without a required constraint",
    "[drawing][drawing-surface]")
{
    auto vertical = drawingSurface(Json::array({Json::array({Json::array(
        {point(0, 0), point(20, 0), point(20, 0, 10), point(0, 0, 10), point(0, 0)})})}));
    CHECK(drawingSurfaceArea(vertical).get<double>() == Catch::Approx(200).margin(1e-5));
    Json outer = {point(0, 0), point(20, 0), point(20, 20), point(0, 20), point(0, 0)};
    Json hole = {point(5, 5), point(5, 15), point(15, 15), point(15, 5), point(5, 5)};
    auto withHole = drawingSurface(Json::array({Json::array({outer, hole})}));
    CHECK(drawingSurfaceArea(withHole).get<double>() == Catch::Approx(300).margin(1e-5));
}

TEST_CASE(
    "Unsupported surfaces preserve boundaries without a false area or fill",
    "[drawing][drawing-surface]")
{
    auto shape =
        evaluateDrawingShape(author({point(0, 0), point(10, 10), point(0, 10), point(10, 0)}));
    CHECK(shape["metrics"]["areaSquareMeters"].is_null());
    CHECK(shape["surface"]["reason"] != "");
    CHECK(drawingSurfaceMesh(shape["surface"]).empty());
    CHECK(shape["authoring"]["points"].size() == 4);
}

TEST_CASE(
    "Every authored vertex can change height without a conversion",
    "[drawing][drawing-surface]")
{
    Json controls = {
        {"version", 2},
        {"kind", "polyline"},
        {"points", {point(0, 0), point(100, 0)}},
        {"curves", {{"0", {point(25, 20), point(75, -20)}}}}};
    DrawingSource source("free-height");
    source.editObjects(Json{
        {"revision", 1},
        {"operations",
         Json::array(
             {{{"type", "insert"},
               {"feature",
                {{"type", "Feature"},
                 {"properties", Json::object()},
                 {"geometry", nullptr},
                 {"erdblick:drawing", controls}}}}})}}
                           .dump());
    auto id = Json::parse(source.rows(0, 1))[0]["id"].get<std::string>();
    auto moved = controls["points"][1];
    moved[2] = moved[2].get<double>() + 25;
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations",
         Json::array(
             {{{"type", "set"},
               {"id", id},
               {"path", "/erdblick:drawing/points/1"},
               {"value",
                moved}}})}}.dump());
    auto edited = Json::parse(source.object(id))["feature"]["erdblick:drawing"];
    CHECK(edited["points"][0] == controls["points"][0]);
    CHECK(edited["points"][1] == moved);
    CHECK(edited["curves"] == controls["curves"]);
    CHECK_FALSE(edited.contains("plane"));
}

TEST_CASE(
    "Imported surfaces follow the requested measurement basis and retain holes",
    "[drawing][drawing-surface]")
{
    Json outer = {point(0, 0), point(20, 0), point(20, 20, 2), point(0, 20), point(0, 0)};
    Json hole = {point(5, 5), point(5, 15), point(15, 15), point(15, 5), point(5, 5)};
    Json geometry = {{"type", "Polygon"}, {"coordinates", {outer, hole}}};
    Json controls = {{"version", 2}, {"kind", "ordinary"}, {"measurements", {{"area", true}}}};
    auto ordinary = evaluateDrawingShape(controls, geometry, "ground");
    CHECK(ordinary["surface"].is_null());
    CHECK(ordinary["metrics"]["areaSquareMeters"].get<double>() > 299);
    auto surface = evaluateDrawingShape(controls, geometry);
    CHECK(surface["geometry"] == geometry);
    CHECK(surface["surface"]["rings"].size() == 2);
    CHECK(surface["metrics"]["areaSquareMeters"].get<double>() > 300);
    CHECK(surface["metrics"]["areaSquareMeters"] == drawingSurfaceArea(surface["surface"]));
    geometry["coordinates"][0][0].erase(2);
    geometry["coordinates"][0].back() = geometry["coordinates"][0][0];
    auto missing = evaluateDrawingShape(controls, geometry);
    CHECK(missing["metrics"]["areaSquareMeters"].is_null());
}

TEST_CASE(
    "Dateline and polar surfaces retain physical topology independently of presentation",
    "[drawing][drawing-surface]")
{
    auto local = [](Json origin, double x, double y, double z)
    {
        auto plane = DrawingFrame::horizontal({origin[0], origin[1], origin[2]});
        auto p = plane.global(x, y);
        p[2] = p[2].get<double>() + z;
        return p;
    };
    for (auto origin : {Json::array({179.99999, 0, 125}), Json::array({0, 89.9, 125})}) {
        Json ring = {
            local(origin, 0, 0, 0),
            local(origin, 20, 0, 1),
            local(origin, 20, 20, 5),
            local(origin, 0, 20, 0),
            local(origin, 0, 0, 0)};
        auto surface = drawingSurface(Json::array({Json::array({ring})}));
        REQUIRE(surface["reason"] == "");
        CHECK(drawingSurfaceArea(surface).get<double>() > 400);
        auto mesh = drawingSurfaceMesh(surface);
        if (origin[1].get<double>() > 85)
            CHECK(mesh.empty());
        else {
            REQUIRE_FALSE(mesh.empty());
            for (size_t i = 0; i < mesh.size(); i += 3) {
                CHECK(std::abs(mesh[i].x - mesh[i + 1].x) < 1);
                CHECK(std::abs(mesh[i].x - mesh[i + 2].x) < 1);
            }
            for (auto const& edge : drawingSurfaceEdges(surface))
                for (auto const& p : edge)
                    CHECK(std::abs(p.x - edge.front().x) < 1);
        }
        CHECK(drawingSurface(Json::array({Json::array({ring})})) == surface);
    }
    auto tooLarge = drawingSurface(Json::array(
        {Json::array({Json::array({point(0, 0), point(110000, 0), point(0, 100), point(0, 0)})})}));
    CHECK(tooLarge["reason"] == "surface_extent_limit");
    CHECK(drawingSurfaceArea(tooLarge).is_null());
}
