#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>
#include "erdblick/drawing.h"

using namespace erdblick;
using Json = nlohmann::json;

/** Compare physical results independently of the transient presentation representation. */
static void sameMetrics(Json const& actual, Json const& expected)
{
    for (auto key : {"lengthMeters", "perimeterMeters", "areaSquareMeters"}) {
        if (expected[key].is_null()) CHECK(actual[key].is_null());
        else CHECK(actual[key].get<double>() == Catch::Approx(expected[key].get<double>()).margin(1e-7));
    }
    CHECK(actual["anglesDegrees"] == expected["anglesDegrees"]);
}

TEST_CASE("Preview caches fixed segments and keeps measurements independent of display detail", "[drawing][preview]")
{
    for (auto space : {"2d", "3d"}) {
        DrawingShapeSession session;
        Json author = {{"version",1},{"kind","polyline"},{"space",space},
            {"points",{{11,48,100},{12,48.2,200},{13,48,50},{14,49,500}}}};
        auto result = session.evaluate(author,nullptr,1,false);
        sameMetrics(result["metrics"], evaluateDrawingShape(author)["metrics"]);
        CHECK(result["stats"]["evaluatedSegments"] == 3);
        author["points"][3] = {14.1,49.1,600};
        result = session.evaluate(author,nullptr,1,false);
        sameMetrics(result["metrics"], evaluateDrawingShape(author)["metrics"]);
        CHECK(result["stats"]["evaluatedSegments"] == 1);
        CHECK(result["stats"]["reusedSegments"] == 2);
        auto zoomed = session.evaluate(author,nullptr,1000,false);
        CHECK(zoomed["stats"]["evaluatedSegments"] == 0);
        CHECK(zoomed["metrics"] == result["metrics"]);
        CHECK(zoomed["geometry"]["coordinates"].size() < result["geometry"]["coordinates"].size());
        author["points"].erase(3);
        result = session.evaluate(author,nullptr,1,false);
        CHECK(result["stats"]["evaluatedSegments"] == 0);
        CHECK(result["stats"]["reusedSegments"] == 2);
    }
}

TEST_CASE("Preview moves only the two incident polygon edges", "[drawing][preview]")
{
    DrawingShapeSession session;
    Json author = {{"version",1},{"kind","polygon"},{"space","2d"},
        {"points",{{0,0},{1,0},{1,1},{0,1}}},{"measurements",{{"area",true}}}};
    session.evaluate(author,nullptr,1,false);
    author["points"][3] = {0,1.1};
    auto result = session.evaluate(author,nullptr,100,false);
    CHECK(result["stats"]["evaluatedSegments"] == 2);
    CHECK(result["stats"]["reusedSegments"] == 2);
    sameMetrics(result["metrics"], evaluateDrawingShape(author)["metrics"]);
    // A small ring cannot disappear into a two-position invalid polygon at low zoom.
    author["points"] = {{0,0},{.00001,0},{.00001,.00001}};
    result = session.evaluate(author,nullptr,50000,false);
    REQUIRE(result["geometry"]["type"] == "Polygon");
    CHECK(result["geometry"]["coordinates"][0].size() >= 4);
}

TEST_CASE("Preview preserves curved, ordinary and planar measurement semantics", "[drawing][preview]")
{
    DrawingShapeSession session;
    Json author = {{"version",1},{"kind","polyline"},{"space","2d"},
        {"points",{{0,0},{1,0},{2,1}}},{"curves",{{"0",{{.2,.5},{.8,.5}}}}}};
    sameMetrics(session.evaluate(author,nullptr,20,false)["metrics"],evaluateDrawingShape(author)["metrics"]);
    author["curves"]["0"][0] = {.3,.7};
    auto result = session.evaluate(author,nullptr,20,false);
    CHECK(result["stats"]["evaluatedSegments"] == 1);
    sameMetrics(result["metrics"],evaluateDrawingShape(author)["metrics"]);
    Json ordinary = {{"type","Polygon"},{"coordinates",{{{0,50,0},{2,50,0},{2,52,0},{0,50,0}}}}};
    author = {{"version",1},{"kind","ordinary"},{"space","2d"}};
    sameMetrics(session.evaluate(author,ordinary,100,false)["metrics"],evaluateDrawingShape(author,ordinary)["metrics"]);
    auto plane = Json::parse(drawingPlane(R"({"action":"horizontal","origin":[11,48,100]})"));
    author = {{"version",1},{"kind","polygon"},{"space","3d"},{"plane",plane},{"points",Json::array()}};
    for (auto const& point : Json::array({{0,0},{100,0},{100,100},{0,100}}))
        author["points"].push_back(Json::parse(drawingPlane(Json{{"action","global"},{"plane",plane},{"position",point}}.dump())));
    sameMetrics(session.evaluate(author,nullptr,20,false)["metrics"],evaluateDrawingShape(author)["metrics"]);
}

TEST_CASE("Transient source publishes evaluated geometry once and retains its previous model on failure", "[drawing][preview]")
{
    DrawingSource source("preview");
    auto empty = source.source();
    Json author = {{"version",1},{"kind","polyline"},{"space","3d"},{"points",{{11,48,0}}},
        {"measurements",{{"distances",true}}}};
    Json request = {{"authoring",author},{"cursor",{12,48,0}},{"visible",true},{"color","#ff0000"},{"toleranceMeters",20}};
    auto reply = Json::parse(source.preview(request.dump()));
    CHECK(source.source() == empty);
    REQUIRE(source.model()->size() == 1);
    auto rows = Json::parse(source.rows(0,1));
    CHECK(rows[0]["vertexCount"].get<size_t>() < 100);
    CHECK(reply["metrics"]["tailMeters"] == reply["metrics"]["lengthMeters"]);
    CHECK(reply["stats"]["evaluatedSegments"] == 1);
    auto feature = source.model()->at(0);
    CHECK(feature->attributeLayers()->size() > 0);
    auto previous = source.model();
    request["cursor"] = {12,91,0};
    CHECK_THROWS(source.preview(request.dump()));
    CHECK(source.model() == previous);
    request["cursor"] = {12.1,48,0};
    CHECK_NOTHROW(source.preview(request.dump()));
    request["visible"] = false; request.erase("cursor");
    reply = Json::parse(source.preview(request.dump()));
    CHECK(source.model()->size() == 0);
    CHECK(reply["metrics"]["tailMeters"] == 0);
    request["visible"] = true; request["cursor"] = {12.1,48,0};
    reply = Json::parse(source.preview(request.dump()));
    CHECK(reply["stats"]["evaluatedSegments"] == 1);
    CHECK(reply["stats"]["reusedSegments"] == 0);
}

TEST_CASE("Preview detail budgets never reduce physical measurements", "[drawing][preview]")
{
    Json author = {{"version",1},{"kind","polyline"},{"space","2d"},{"points",Json::array()}};
    for (size_t i=0;i<5000;++i) author["points"].push_back({i*.00002, i%2 ? .001 : 0});
    DrawingShapeSession session;
    auto result = session.evaluate(author,nullptr,.02,false);
    CHECK(result["stats"]["presentationLimited"] == true);
    CHECK(result["geometry"]["coordinates"].size() <= 4096);
    sameMetrics(result["metrics"],evaluateDrawingShape(author)["metrics"]);
}

TEST_CASE("Preview editing keeps ordinary ring closure and preserves polar controls", "[drawing][preview]")
{
    DrawingSource source("edit-preview");
    Json feature = {{"type","Feature"},{"geometry",{{"type","Polygon"},{"coordinates",{{{0,0},{1,0},{0,1},{0,0}}}}}},
        {"erdblick:drawing",{{"version",1},{"kind","ordinary"},{"space","2d"}}}};
    Json request = {{"feature",feature},{"edit",{{"path","/geometry/coordinates/0/0"},{"position",{.1,.1}}}},
        {"visible",true},{"color","#2266cc"},{"toleranceMeters",10}};
    auto reply = Json::parse(source.preview(request.dump()));
    CHECK(reply["metrics"]["areaSquareMeters"].get<double>() > 0);
    auto coordinates = source.model()->toJson()["features"][0]["geometry"]["coordinates"][0];
    CHECK(coordinates.front() == coordinates.back());
    request = {{"authoring",{{"version",1},{"kind","polyline"},{"space","2d"},{"points",{{10,80},{10,90}}}}},
        {"visible",true},{"color","#2266cc"},{"toleranceMeters",100}};
    reply = Json::parse(source.preview(request.dump()));
    CHECK(reply["metrics"]["lengthMeters"].get<double>() > 1000000);
    CHECK(source.model()->size() == 1);
    request["authoring"]["points"] = {{179,10},{-179,11}};
    reply = Json::parse(source.preview(request.dump()));
    auto display = source.model()->toJson()["features"][0]["geometry"];
    REQUIRE(display["type"] == "GeometryCollection");
    CHECK(display["geometries"].size() == 2);
}
