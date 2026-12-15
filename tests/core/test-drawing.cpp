#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>
#include <catch2/matchers/catch_matchers.hpp>
#include <fstream>
#include <numbers>
#include "erdblick/drawing.h"
#include "drawing-fixtures.h"
#include "erdblick/parser.h"
#include "erdblick/style-filter-plan.h"
#include "erdblick/subset-renderer.h"
#include "erdblick/gpu-render-packet.h"

using namespace erdblick;
using erdblick::test::DrawingFrame;
using Json = nlohmann::json;

TEST_CASE("Drawing fallback color recognizes CSS and packed RGBA object colors", "[drawing]")
{
    DrawingSource source("drawing-color-capability");
    auto feature = Json{
        {"type", "Feature"},
        {"properties", Json::object()},
        {"geometry", {{"type", "Point"}, {"coordinates", {0, 0, 0}}}}};
    std::vector<std::pair<Json, int>> cases = {
        {"#2266cc", 0},
        {uint64_t{0xff2266ff}, 0},
        {-1, 0},
        {0, 0},
        {"", 0},
        {"invalid-color", 0},
        {1.5, 0},
        {true, 0},
        {false, 1},
        {nullptr, 1}};
    for (auto const& [color, missing] : cases) {
        feature["properties"]["color"] = color;
        source.replace(feature.dump());
        CHECK(Json::parse(source.describe())["missingColorCount"] == missing);
    }
    feature["properties"].erase("color");
    source.replace(feature.dump());
    CHECK(Json::parse(source.describe())["missingColorCount"] == 1);
}

TEST_CASE("Coordinate import becomes GeoJSON with units, identity and rollback", "[drawing]")
{
    DrawingSource source("virtual-test");
    std::string text = "\xef\xbb\xbf 11\t48 -12.5 \"Über gate\"\r\n12 49 \"123 gate\"\r\n\n";
    source.replace(drawingCoordinatesToGeoJson(text));
    auto rows = Json::parse(source.rows(0, 100));
    REQUIRE(rows.size() == 2);
    CHECK(rows[0]["heightCm"] == -12.5);
    CHECK(rows[0]["position"][2] == -0.125);
    CHECK(rows[1]["heightCm"] == 0);
    CHECK(rows[1]["description"] == "123 gate");
    CHECK(source.source() == drawingCoordinatesToGeoJson(text));
    auto oldModel = source.model();
    CHECK_THROWS(source.replace(drawingCoordinatesToGeoJson(text + "NaN 4 bad\n")));
    CHECK(source.model() == oldModel);
    CHECK(source.source() == drawingCoordinatesToGeoJson(text));
    source.editDescription(rows[0]["id"], "New \"description\"\nUnicode ✓");
    auto edited = Json::parse(source.rows(0, 100));
    CHECK(edited[0]["id"] == rows[0]["id"]);
    CHECK(edited[0]["description"] == "New \"description\"\nUnicode ✓");
    CHECK(Json::parse(source.source())["features"][1]["properties"]["description"] == "123 gate");
    source.append(13, 50, "new point");
    CHECK(Json::parse(source.rows(0, 100))[2]["heightCm"] == 0);
    DrawingSource reopened("virtual-reopened");
    reopened.replace(source.source());
    CHECK(Json::parse(reopened.rows(0, 100))[0]["description"] == edited[0]["description"]);
}

TEST_CASE("Coordinate import consumes finite decimal fields in full", "[drawing]")
{
    auto const document = Json::parse(drawingCoordinatesToGeoJson("+1.25e1 -.5 +2.5e2 survey\n"));
    CHECK(
        document.at("features").at(0).at("geometry").at("coordinates") ==
        Json::array({12.5, -0.5, 2.5}));
    for (auto const* invalid : {"12x", "1,5", "0x1p0", "nan", "inf", "1e309", "1e-999", "+-1"}) {
        CAPTURE(invalid);
        CHECK_THROWS_WITH(
            drawingCoordinatesToGeoJson(std::string(invalid) + " 0 survey"),
            "Line 1, longitude: expected a finite decimal number");
    }
    CHECK_THROWS_WITH(
        drawingCoordinatesToGeoJson("0 0 1e309 survey"),
        "Line 1, height: expected a finite decimal number");
}

TEST_CASE("Object row names take precedence without overwriting descriptions", "[drawing]")
{
    DrawingSource source("drawing-names");
    source.replace(drawingCoordinatesToGeoJson("10 10 Original description\n"));
    auto row = Json::parse(source.rows(0, 1))[0];
    auto rename = [&](std::string const& name)
    {
        source.editObjects(Json{
            {"revision", Json::parse(source.describe())["revision"]},
            {"operations",
             Json::array(
                 {{{"type", "set"},
                   {"id", row["id"]},
                   {"path", "/properties/name"},
                   {"value",
                    name}}})}}.dump());
    };
    rename("Survey point");
    CHECK(Json::parse(source.rows(0, 1))[0]["description"] == "Survey point");
    CHECK(
        Json::parse(source.source())["features"][0]["properties"]["description"] ==
        "Original description");
    rename("");
    CHECK(Json::parse(source.rows(0, 1))[0]["description"] == "Original description");
    CHECK(Json::parse(source.rows(0, 1))[0]["id"] == row["id"]);
}

TEST_CASE("Join persists a polygon in GeoJSON in file order", "[drawing]")
{
    DrawingSource source("virtual-join");
    source.replace(drawingCoordinatesToGeoJson("10 10 a\n11 10 b\n11 11 c\n10 11 d\n"));
    auto const text = source.source();
    auto rows = Json::parse(source.rows(0, 10));
    source.join(Json::array({rows[3]["id"], rows[1]["id"], rows[0]["id"]}).dump());
    REQUIRE(source.model()->size() == 5);
    CHECK(source.source() != text);
    DrawingSource reloaded("joined-reload");
    reloaded.replace(source.source());
    CHECK(Json::parse(reloaded.describe())["joined"] == true);
    CHECK(reloaded.model()->size() == 5);
    auto geometry = source.model()->toJson()["features"][4]["geometry"];
    CHECK(geometry["coordinates"][0].front() == geometry["coordinates"][0].back());
    CHECK_THROWS(source.join(Json::array({rows[0]["id"], rows[1]["id"]}).dump()));
    CHECK(source.model()->size() == 5);
    source.join("[]");
    CHECK(source.model()->size() == 4);
    source.replace(drawingCoordinatesToGeoJson("10 10 a\n11 11 b\n10 11 c\n11 10 d\n"));
    rows = Json::parse(source.rows(0, 10));
    CHECK_THROWS(source.join(
        Json::array({rows[0]["id"], rows[1]["id"], rows[2]["id"], rows[3]["id"]}).dump()));
}

TEST_CASE("Recovery preserves surviving and retired record identities", "[drawing]")
{
    DrawingSource original("drawing-recovery");
    original.replace(drawingCoordinatesToGeoJson("0 0 a\n1 1 b\n2 2 c\n"));
    original.replace(drawingCoordinatesToGeoJson("2 2 c\n0 0 a\n"));
    auto const before = Json::parse(original.rows(0, 10));
    CHECK(before[0]["id"] == "3");
    CHECK(before[1]["id"] == "1");
    DrawingSource recovered("drawing-recovery");
    CHECK_THROWS(recovered.restore(original.source(), R"({"ids":["1","1"],"nextId":"4"})"));
    CHECK_THROWS(recovered.restore(original.source(), R"({"ids":["1"],"nextId":"4"})"));
    recovered.restore(original.source(), original.checkpoint());
    CHECK(Json::parse(recovered.rows(0, 10)) == before);
    recovered.append(3, 3, "new");
    CHECK(Json::parse(recovered.rows(0, 10))[2]["id"] == "4");
}

TEST_CASE("Standard GeoJSON remains inert and roundtrips its original source", "[drawing]")
{
    DrawingSource source("virtual-json");
    std::string text = R"({
      "type":"Feature","id":9007199254740993,"typeId":"malicious-native-type",
      "properties":{"layer":"ordinary data","nested":{"$mapgetRelation":42},
        "tagged":{"_bytes":true,"hex":"not hex"}, "multi":{"_multimap":true,"value":3},
        "mask":{"_bitmask":true,"bits":"abc","schema":"none","typeId":1}},
      "foreign":{"keep":true},
      "geometry":{"type":"GeometryCollection","geometries":[
        {"type":"GeometryCollection","geometries":[{"type":"Point","coordinates":[11,48,2]}]},
        {"type":"MultiLineString","coordinates":[[[10,47],[11,48]],[[12,49],[13,50]]]},
        {"type":"MultiPolygon","coordinates":[[[[10,10],[12,10],[12,12],[10,12],[10,10]],
            [[10.5,10.5],[10.5,11],[11,11],[11,10.5],[10.5,10.5]]]]}
      ]}})";
    source.replace(text);
    const auto canonical = source.source();
    CHECK(Json::parse(canonical)["properties"] == Json::parse(text)["properties"]);
    CHECK(Json::parse(canonical)["foreign"] == Json::parse(text)["foreign"]);
    REQUIRE(source.model()->size() == 1);
    auto data = source.model()->toJson()["features"][0]["properties"];
    CHECK(data["user"]["layer"] == "ordinary data");
    CHECK(data["user"]["nested"]["$mapgetRelation"] == 42);
    CHECK(data["user"]["tagged"]["hex"] == "not hex");
    CHECK(data["user"]["multi"]["value"] == 3);
    CHECK(data["user"]["mask"]["schema"] == "none");
    CHECK(Json::parse(source.rows(0, 10))[0]["externalId"] == "9007199254740993");
    CHECK_THROWS(source.replace(R"({"type":"Point","type":"Point","coordinates":[1,2]})"));
    CHECK_THROWS(source.replace(R"({"type":"Point","coordinates":[1,2,3,4]})"));
    CHECK(source.source() == canonical);
    source.replace(R"({"type":"Feature","properties":null,"geometry":null})");
    CHECK(source.model()->size() == 1);
    CHECK(Json::parse(source.describe())["bounds"].is_null());
}

TEST_CASE("Virtual objects pass through native schema filtering and packet rendering", "[drawing]")
{
    DrawingSource source("virtual-pipeline");
    source.replace(drawingCoordinatesToGeoJson("11 48 123 \"visible\"\n12 49 0 \"hidden\"\n"));
    FeatureLayerStyle style(SharedUint8Array(R"(
name: Drawing fixture
version: 2
rules:
  - geometry: point
    filter: attributes.drawing.description == "visible"
    color: "#ff8800"
    width: 8
)"));
    INFO(style.validationReport().dump());
    REQUIRE(style.isValid());
    auto plan =
        planStyleFilter(style, *source.model()->layerInfo(), FeatureStyleRule::NoHighlight, 7);
    REQUIRE(plan.valid);
    SharedUint8Array subset, schema, dictionary;
    source.filter(
        Json{{"filterId", "local"}, {"generation", 1}, {"channels", plan.toJsValue()["channels"]}}
            .dump(),
        subset);
    source.schema(schema);
    source.dictionary(dictionary);
    auto metadata = Json::parse(source.describe())["metadata"];
    TileLayerParser parser;
    parser.installMapSchema(schema, metadata["schemaId"]);
    parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
    parser.addFieldDict(dictionary);
    auto decoded = parser.readTileSubsetLayer(subset);
    INFO(decoded.toJson());
    INFO(source.model()->toJson().dump());
    CHECK(decoded.numEntries() == 1);
    CHECK(decoded.partition()["kind"] == "object");
    TileSubsetLayerRenderer renderer(0, "drawing", style, FeatureStyleRule::NoHighlight, 7);
    renderer.addTileSubsetContribution(decoded, 1, 0, 1, 0, 1);
    renderer.run();
    CHECK_FALSE(renderer.renderPacketBytes().empty());
    SharedUint8Array snapshot;
    auto rows = Json::parse(source.rows(0, 10));
    source.snapshot(Json::array({rows[0]["featureId"]}).dump(), snapshot);
    auto inspection = parser.readTileFeatureLayer(snapshot);
    CHECK(inspection.numFeatures() == 1);
}

TEST_CASE(
    "Measurement uses ellipsoidal geodesics and continuous dateline render paths",
    "[drawing]")
{
    CHECK(drawingDistance(0, 0, 1, 0) == Catch::Approx(111319.490793).margin(0.001));
    CHECK(drawingDistance(0, 0, 0, 1) == Catch::Approx(110574.388558).margin(0.001));
    CHECK(
        drawingDistance(174.81, -41.32, -5.50, 40.96) == Catch::Approx(19959679.267).margin(0.001));
    CHECK(drawingDistance(180, 0, -180, 0) == 0);
    CHECK(drawingDistance(1, 90, 80, 90) == 0);
    CHECK_THROWS(drawingDistance(0, 91, 0, 0));
    auto preview = Json::parse(
        drawingToolGeoJson(R"({"points":[[0,0],[179.9,0]],"maxSegmentLength":100})", true));
    for (auto const& feature : preview["features"])
        if (feature["id"] == "path")
            CHECK(feature["geometry"]["coordinates"].size() == 2049);
    CHECK_THROWS(drawingToolGeoJson(R"({"points":[[0,0],[1,1],[2,2]]})", true));
    DrawingSource source("virtual-measurement");
    source.replace(drawingToolGeoJson(R"({"points":[[179,0],[-179,0]]})", false));
    auto const features = Json::parse(source.source())["features"];
    CHECK(features.size() == 5);  // Clicked points, segment label, path, total label.
    for (auto const& feature : features) {
        if (feature["id"] != "path")
            continue;
        auto const& geometry = feature["geometry"];
        CHECK(geometry["type"] == "MultiLineString");
        REQUIRE(geometry["coordinates"].size() == 2);
        for (auto const& line : geometry["coordinates"]) {
            for (size_t i = 1; i < line.size(); ++i) {
                CHECK(std::abs(line[i][0].get<double>()) <= 180);
                CHECK(std::abs(line[i][0].get<double>() - line[i - 1][0].get<double>()) < 1);
            }
        }
    }
    DrawingSource reopened("measurement-reopened");
    CHECK_NOTHROW(reopened.replace(source.source()));
}

TEST_CASE("Drawing metrics and snapping share WGS84 geodesics", "[drawing]")
{
    auto square = Json::parse(drawingMetrics("[[0,0],[1,0],[1,1],[0,1]]"));
    CHECK(square["areaSquareMeters"].get<double>() == Catch::Approx(12308778361.46945).margin(0.1));
    CHECK(Json::parse(drawingMetrics("[[0,1],[0,0],[1,0]]"))["angleDegrees"] == 90);
    auto snapped = Json::parse(drawingSnap(0, 0, 1, .8));
    CHECK(
        drawingDistance(0, 0, snapped[0], snapped[1]) ==
        Catch::Approx(drawingDistance(0, 0, 1, .8)).margin(1e-6));
    auto angle = Json::parse(
        drawingMetrics(Json::array({Json::array({0, 1}), Json::array({0, 0}), snapped}).dump()));
    CHECK(angle["angleDegrees"].get<double>() == Catch::Approx(45).margin(1e-8));
    CHECK_THROWS(drawingMetrics("[[0,91]]"));
    CHECK_THROWS(drawingSnap(0, 0, 181, 0));
}

TEST_CASE("Drawing tools produce persistent geometry, colors and measurement labels", "[drawing]")
{
    for (auto mode : {"distance", "area", "angle", "point", "polygon", "pen", "ellipse"}) {
        Json request = {
            {"mode", mode},
            {"color", "#123abc"},
            {"unit", "miles"},
            {"points", Json::array({Json::array({0, 0}), Json::array({1, 1})})}};
        if (std::string(mode) == "area" || std::string(mode) == "polygon" ||
            std::string(mode) == "angle")
            request["points"].push_back({2, 0});
        auto text = drawingToolGeoJson(request.dump(), false);
        DrawingSource source("drawing-tool-test");
        CHECK_NOTHROW(source.replace(text));
        auto collection = Json::parse(text);
        bool shape = false, labels = false;
        for (auto const& feature : collection["features"]) {
            CHECK(feature["properties"]["color"] == "#123abc");
            shape |= feature["geometry"]["type"] == "Polygon";
            labels |= feature["properties"]["role"] == "measurement-label";
        }
        CHECK(
            shape ==
            (std::string(mode) == "area" || std::string(mode) == "polygon" ||
             std::string(mode) == "ellipse"));
        CHECK(
            labels ==
            (std::string(mode) == "area" || std::string(mode) == "distance" ||
             std::string(mode) == "angle"));
    }
    auto crossing = Json::parse(drawingToolGeoJson(
        R"({"mode":"area","points":[[179,0],[-179,0],[-179,1],[179,1]]})",
        false));
    for (auto const& feature : crossing["features"])
        if (feature["id"] == "shape")
            CHECK(feature["geometry"]["type"] == "MultiPolygon");
    CHECK_THROWS(drawingToolGeoJson(R"({"mode":"unknown","points":[]})", false));
}

TEST_CASE(
    "Bundled drawing style is valid for coordinate, imported and measurement roles",
    "[drawing]")
{
    std::ifstream input(std::string(ERDBLICK_TEST_STYLES_DIRECTORY) + "/drawing-style.yaml");
    REQUIRE(input.good());
    std::string text((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>());
    FeatureLayerStyle style{SharedUint8Array(text)};
    INFO(style.validationReport().dump());
    REQUIRE(style.isValid());
    REQUIRE(style.validationReport()["valid"] == true);
    DrawingSource source("drawing-style-test");
    for (
        auto const& data :
        {drawingCoordinatesToGeoJson("0 0 a\n1 0 b\n1 1 c\n"),
         std::string(
             R"({"type":"Feature","properties":{},"geometry":{"type":"LineString","coordinates":[[0,0],[1,1]]}})"),
         drawingToolGeoJson(R"({"points":[[0,0],[1,0]],"color":"#12ab78"})", false)})
    {
        source.replace(data);
        auto const plan =
            planStyleFilter(style, *source.model()->layerInfo(), FeatureStyleRule::NoHighlight, 7);
        REQUIRE(plan.valid);
        SharedUint8Array subset, schema, dictionary;
        auto request = Json{
            {"filterId", "local"},
            {"generation", 1},
            {"channels", plan.toJsValue()["channels"]},
            {"bindings", {{"drawingColor", "#20a6d2"}, {"measurementColor", "#ff8a24"}}}};
        source.filter(request.dump(), subset);
        source.schema(schema);
        source.dictionary(dictionary);
        auto metadata = Json::parse(source.describe())["metadata"];
        TileLayerParser parser;
        parser.installMapSchema(schema, metadata["schemaId"]);
        parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
        parser.addFieldDict(dictionary);
        auto decoded = parser.readTileSubsetLayer(subset);
        INFO(decoded.toJson());
        TileSubsetLayerRenderer renderer(0, "drawing", style, FeatureStyleRule::NoHighlight, 7);
        renderer.addTileSubsetContribution(decoded, 1, 0, 1, 0, 1);
        renderer.run();
        auto packet = GpuRenderPacketCodec::validate(renderer.renderPacketBytes());
        CHECK(packet.streamCount > 0);
        CHECK(packet.labelCount == (data.find("measurement-label") == std::string::npos ? 0 : 2));
    }
}

TEST_CASE("Local maps emit original vertex picks and independent polygon paints", "[drawing][vertices]")
{
    DrawingSource source("local-vertices");
    source.replace(R"({"type":"Feature","properties":{},"geometry":{
        "type":"GeometryCollection","geometries":[
            {"type":"LineString","coordinates":[[0,0],[1,1]]},
            {"type":"Polygon","coordinates":[[[0,0],[3,0],[0,3],[0,0]],
                [[0.2,0.2],[0.2,0.4],[0.4,0.2],[0.2,0.2]]]}]}})");
    auto const original = source.source();
    SharedUint8Array schema;
    source.schema(schema);
    auto metadata = Json::parse(source.describe())["metadata"];
    TileLayerParser parser;
    parser.installMapSchema(schema, metadata["schemaId"]);
    parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
    auto filtered = [&](char const* scope, unsigned mask, Json bindings)
    {
        SharedUint8Array subset, dictionary;
        Json channel = {{"channelId", "view-geometry-0:0"}, {"scope", scope},
                        {"geometryTypes", mask}, {"featureTypes", {"DrawingFeature"}}};
        source.filter(Json{{"filterId", "local"}, {"generation", 1},
                           {"channels", Json::array({channel})},
                           {"drawingViewport", {{"camPosLon", 0}, {"camPosLat", 0}}},
                           {"bindings", std::move(bindings)}}.dump(), subset);
        source.dictionary(dictionary);
        parser.addFieldDict(dictionary);
        return parser.readTileSubsetLayer(subset);
    };
    auto vertex = filtered("shapepoint", 2, Json::object());
    REQUIRE(vertex.numEntries() == 2);
    auto pick = vertex.resolvePick(0, 1, 0);
    CHECK(pick["scope"] == "shapepoint");
    CHECK(pick["pointIndex"] == 1);
    CHECK(pick["geometryOrdinal"] == 0);
    for (bool fill : {true, false}) {
        for (bool outlines : {true, false}) {
            Json bindings{{"drawingPolygonFill", fill}, {"drawingPolygonOutlines", outlines}};
            // The unrelated line survives even when both polygon paints are hidden.
            CHECK(filtered("shapepoint", 2, bindings).numEntries() == 2);
            auto subset = filtered("feature", 6, bindings).toJson();
            // The first LineString belongs to the path. Additional lines are
            // the shell and hole, with no synthetic bridge between rings.
            auto first = subset.find("LineString");
            REQUIRE(first != std::string::npos);
            auto const next = subset.find("LineString", first + 1);
            CHECK((next != std::string::npos) == outlines);
            CHECK((subset.find("Polygon") != std::string::npos) == fill);
        }
    }
    CHECK(source.source() == original);
    source.replace(R"({"type":"Feature","properties":{},"geometry":null,
        "erdblick:drawing":{"version":2,"kind":"polyline","points":[[0,0],[1,1]]}})");
    CHECK(filtered("shapepoint", 2, Json::object()).numEntries() == 2);
    source.replace(R"({"type":"Feature","properties":{},"geometry":null,
        "erdblick:drawing":{"version":2,"kind":"point","points":[[0,0]]}})");
    CHECK(filtered("shapepoint", 1, Json::object()).numEntries() == 1);
}

TEST_CASE("Local filter grouping uses mapget model semantics", "[drawing]")
{
    DrawingSource source("drawing-groups-test");
    source.replace(drawingCoordinatesToGeoJson("0 0 a\n0.01 0 b\n1 1 c\n"));
    auto rows = Json::parse(source.rows(0, 10));
    Json channel = {
        {"channelId", "grouped"},
        {"scope", "feature"},
        {"geometryTypes", 1},
        {"group", {{"kind", "point-grid"}, {"origin", {0, 0, 0}}, {"cellSize", {0.1, 0.1, 1}}}}};
    SharedUint8Array subset, schema, dictionary;
    Json request =
        {{"filterId", "groups"}, {"generation", 1}, {"channels", Json::array({channel})}};
    CHECK_NOTHROW(source.filter(request.dump(), subset));
    source.schema(schema);
    source.dictionary(dictionary);
    auto metadata = Json::parse(source.describe())["metadata"];
    TileLayerParser parser;
    parser.installMapSchema(schema, metadata["schemaId"]);
    parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
    parser.addFieldDict(dictionary);
    CHECK(parser.readTileSubsetLayer(subset).numEntries() == 2);
    request["channels"][0].erase("group");
    request["roots"] = Json::array({{{"featureId", rows[2]["featureId"]}}});
    source.filter(request.dump(), subset);
    // Relation traversal roots do not restrict ordinary feature channels.
    CHECK(parser.readTileSubsetLayer(subset).numEntries() == 3);
    request["channels"][0]["scope"] = "relation";
    CHECK_THROWS(source.filter(request.dump(), subset));
}

TEST_CASE("Input limits fail transactionally before publishing a source", "[drawing]")
{
    DrawingSource source("drawing-limits");
    source.replace(drawingCoordinatesToGeoJson("0 0 original\n"));
    CHECK_THROWS(source.replace(std::string(32U * 1024U * 1024U + 1, ' ')));
    CHECK_THROWS(source.replace(std::string("0 0 ") + char(0xff)));
    std::string manyRows;
    for (size_t i = 0; i < 100001; ++i)
        manyRows += "0 0 row\n";
    CHECK_THROWS(source.replace(drawingCoordinatesToGeoJson(manyRows)));
    CHECK(source.source() == drawingCoordinatesToGeoJson("0 0 original\n"));
    DrawingSource geojson("drawing-json-limits");
    CHECK_THROWS(geojson.replace(
        R"({"type":"Feature","geometry":null,"properties":{"id":9223372036854775808}})"));
    CHECK_THROWS(geojson.replace(std::string(66, '[') + "0" + std::string(66, ']')));
}

TEST_CASE("Maximum coordinate row capacity passes native filtering", "[.drawing-capacity]")
{
    DrawingSource source("drawing-capacity");
    std::string text;
    for (size_t i = 0; i < 100000; ++i)
        text += std::to_string(double(i) / 1000) + " 0 row\n";
    source.replace(drawingCoordinatesToGeoJson(text));
    CHECK(source.model()->size() == 100000);
    CHECK(Json::parse(source.rows(99900, 200)).size() == 100);
    SharedUint8Array subset;
    source.filter(
        R"({"filterId":"capacity","generation":1,"channels":[{"channelId":"points","scope":"feature","geometryTypes":1}]})",
        subset);
    CHECK_FALSE(subset.toString().empty());
}

TEST_CASE(
    "Structured GeoJSON edits preserve user roles, foreign members and exact integer IDs",
    "[drawing]")
{
    DrawingSource source("drawing-unified-edits");
    source.replace(R"({"type":"FeatureCollection","foreign":{"keep":true},"features":[
        {"type":"Feature","id":9007199254740993,"properties":{"description":"user join","role":"join"},"geometry":{"type":"Point","coordinates":[0,0]}},
        {"type":"Feature","properties":null,"geometry":{"type":"Point","coordinates":[1,0]}},
        {"type":"Feature","properties":{},"geometry":{"type":"Point","coordinates":[1,1]}}
    ]})");
    CHECK_FALSE(Json::parse(source.describe())["joined"].get<bool>());
    source.join("[]");
    CHECK(source.model()->size() == 3);
    auto rows = Json::parse(source.rows(0, 10));
    source.join(Json::array({rows[2]["id"], rows[0]["id"], rows[1]["id"]}).dump());
    auto joined = Json::parse(source.source());
    CHECK(joined["features"].size() == 4);
    CHECK(joined["foreign"]["keep"] == true);
    CHECK(joined["features"][3]["erdblick:generated"] == "join");
    CHECK(joined["features"][3]["geometry"]["coordinates"][0][0] == Json::array({0, 0, 0}));
    DrawingSource restored("drawing-unified-restored");
    restored.replace(source.source());
    restored.join("[]");
    CHECK(restored.model()->size() == 3);
    auto row = Json::parse(restored.rows(0, 1))[0];
    restored.editDescription(row["id"], "changed");
    auto edited = Json::parse(restored.source());
    CHECK(edited["features"][0]["id"].get<uint64_t>() == 9007199254740993ULL);
    CHECK(edited["features"][0]["properties"]["role"] == "join");
    CHECK(edited["features"][0]["properties"]["description"] == "changed");
    CHECK(edited["foreign"]["keep"] == true);
    source.replace(
        R"({"type":"Feature","id":123456789012345678901234567890,"properties":{},"geometry":null})");
    auto const raw = source.source();
    CHECK_THROWS(source.editDescription(Json::parse(source.rows(0, 1))[0]["id"], "blocked"));
    CHECK(source.source() == raw);
    source.replace(R"({"type":"Point","coordinates":[2,3]})");
    source.append(3, 4, "appended");
    CHECK(
        Json::parse(source.source())["features"][0]["geometry"]["coordinates"] ==
        Json::array({2, 3, 0}));
}

namespace
{
Json authored(std::string kind, Json points)
{
    return {{"version", 2}, {"kind", kind}, {"points", points}};
}
std::string insertObject(DrawingSource& source, Json author)
{
    auto revision = Json::parse(source.describe())["revision"];
    Json feature = {
        {"type", "Feature"},
        {"geometry", nullptr},
        {"properties", {{"color", "#20a6d2"}}},
        {"erdblick:object", "persistent-object"},
        {"erdblick:drawing", author}};
    Json operation = {{"type", "insert"}, {"feature", feature}};
    source
        .editObjects(Json{{"revision", revision}, {"operations", Json::array({operation})}}.dump());
    return Json::parse(source.rows(0, 1))[0]["id"];
}
}  // namespace

TEST_CASE(
    "One authored object owns its derived labels, ticks and atomic edits",
    "[drawing][drawing-shape]")
{
    DrawingSource source("shape-test");
    auto author = authored("polyline", {{11, 48}, {11.01, 48}, {11.01, 48.01}});
    author["measurements"] =
        {{"distances", true}, {"angles", true}, {"ticks", true}, {"intervalMeters", 100}};
    auto id = insertObject(source, author);
    auto root = Json::parse(source.source());
    REQUIRE(root["features"].size() == 1);
    REQUIRE(source.model()->size() == 1);
    CHECK(source.source().find("Total ") == std::string::npos);
    CHECK(source.model()->at(0)->attributeLayers()->size() == 1);
    auto object = Json::parse(source.object(id));
    CHECK(object["metrics"]["lengthMeters"].get<double>() > 1800);
    auto saved = source.source();
    CHECK_THROWS(source.editObjects(
        Json{{"revision", 0}, {"operations", Json::array({{{"type", "delete"}, {"id", id}}})}}
            .dump()));
    CHECK(source.source() == saved);
    CHECK_THROWS(source.editObjects(Json{
        {"revision", object["revision"]},
        {"operations",
         Json::array(
             {{{"type", "set"},
               {"id", id},
               {"path", "/properties/name"},
               {"value", "must rollback"}},
              {{"type", "set"},
               {"id", id},
               {"path", "/erdblick:drawing/points/0/1"},
               {"value", 91}}})}}.dump()));
    CHECK(source.source() == saved);
    source.editObjects(Json{
        {"revision", object["revision"]},
        {"operations",
         Json::array(
             {{{"type", "author"},
               {"id", id},
               {"value",
                {{"measurements",
                  {{"distances", false}, {"angles", false}, {"ticks", false}}}}}}})}}
                           .dump());
    CHECK(Json::parse(source.rows(0, 1))[0]["id"] == id);
    CHECK(
        Json::parse(source.source())["features"][0]["geometry"] == root["features"][0]["geometry"]);
    CHECK(
        Json::parse(source.object(id))["metrics"]["lengthMeters"] ==
        object["metrics"]["lengthMeters"]);
}

TEST_CASE(
    "Angle labels occupy the measured wedge using curve tangents and the physical plane",
    "[drawing][drawing-shape]")
{
    auto anchor = [](Json const& shape)
    {
        Json result;
        for (auto const& decoration : shape["decorations"])
            if (decoration["role"] == "angle-label") {
                REQUIRE(result.is_null());
                result = decoration["position"];
            }
        REQUIRE(result.is_array());
        return result;
    };
    for (double x : {-1., 1.})
        for (double y : {-1., 1.}) {
            auto author = authored("polyline", {{0, y * .01}, {0, 0}, {x * .01, 0}});
            author["measurements"] = {{"angles", true}};
            auto result = evaluateDrawingShape(author);
            CHECK(
                result["metrics"]["anglesDegrees"][0].get<double>() ==
                Catch::Approx(90).margin(1e-8));
            auto p = anchor(result);
            CHECK(p[0].get<double>() * x > 0);
            CHECK(p[1].get<double>() * y > 0);
            CHECK(std::abs(p[0].get<double>()) < .0015);
            CHECK(std::abs(p[1].get<double>()) < .0015);
        }
    auto flat = authored("polyline", {{0, .001, 0}, {0, 0, 0}, {.001, 0, 0}});
    flat["measurements"] = {{"angles", true}, {"heightDelta", false}};
    auto angleLabel = [&]()
    {
        auto result = drawingShapeDisplay(
            evaluateDrawingShape(flat), flat, nullptr, evaluateDrawingShape(flat, nullptr, "ground"));
        return result["decorations"].at(0);
    };
    CHECK(angleLabel()["text"] == "90.00°");
    flat["points"][1][2] = 100;
    CHECK(angleLabel()["text"].get<std::string>().starts_with("3D "));
    CHECK(angleLabel()["text"].get<std::string>().ends_with("2D 90.00°"));

    auto curve = authored("polyline", {{-.01, 0}, {0, 0}, {.01, 0}});
    curve["measurements"] = {{"angles", true}, {"heightDelta", false}};
    curve["curves"] = {{"0", {{-.008, 0}, {0, .005}}}};
    auto curved = anchor(evaluateDrawingShape(curve));
    CHECK(curved[0].get<double>() > 0);
    CHECK(curved[1].get<double>() > 0);
    curve.erase("curves");
    auto straight = anchor(evaluateDrawingShape(curve));
    CHECK(std::isfinite(straight[0].get<double>()));
    CHECK(std::abs(straight[1].get<double>()) > 0);
    curve["points"] = {{0, 0}, {0, 0}, {.01, 0}};
    CHECK(evaluateDrawingShape(curve)["decorations"].empty());

    // The ordinary GeoJSON evaluator and geographic authoring use the same labels.
    Json ordinary = {
        {"version", 2},
        {"kind", "ordinary"},
        {"measurements", {{"angles", true}, {"heightDelta", false}}}};
    auto p = anchor(evaluateDrawingShape(
        ordinary,
        {{"type", "LineString"}, {"coordinates", {{0, .01}, {0, 0}, {.01, 0}}}},
        "ground"));
    CHECK(p[0].get<double>() > 0);
    CHECK(p[1].get<double>() > 0);
    auto polar = authored("polyline", {{179.99, 84.99}, {179.99, 85}, {-179.99, 85}});
    polar["measurements"] = {{"angles", true}, {"heightDelta", false}};
    auto edge = anchor(evaluateDrawingShape(polar));
    CHECK(edge[1].get<double>() < 85);
    CHECK(std::abs(edge[0].get<double>()) <= 180);

    DrawingFrame frame{{0, 0, 0}, {0, 1, 0}, {1, 0, 0}};
    auto global = [&](double x, double y)
    {
        return frame.global(x, y);
    };
    auto spatial = authored("polyline", {global(0, 100), global(0, 0), global(100, 0)});
    spatial["measurements"] = {{"angles", true}, {"heightDelta", false}};
    auto local = frame.local(anchor(evaluateDrawingShape(spatial)));
    CHECK(local[0] == Catch::Approx(15 / std::sqrt(2)).margin(.001));
    CHECK(local[1] == Catch::Approx(15 / std::sqrt(2)).margin(.001));
    CHECK(local[2] == Catch::Approx(0).margin(.001));
}

TEST_CASE(
    "Lifted paths measure altitude and Earth curvature independently of rendering",
    "[drawing][drawing-shape]")
{
    auto vertical = evaluateDrawingShape(authored("polyline", {{11, 48, 0}, {11, 48, 100}}));
    CHECK(vertical["metrics"]["lengthMeters"].get<double>() == Catch::Approx(100).margin(1e-7));
    auto elevated = evaluateDrawingShape(authored("polyline", {{0, 0, 1000}, {1, 0, 1000}}));
    auto expected = drawingDistance(0, 0, 1, 0) * (1 + 1000.0 / 6378137);
    CHECK(
        elevated["metrics"]["lengthMeters"].get<double>() == Catch::Approx(expected).margin(0.001));
    auto surface =
        evaluateDrawingShape(authored("polyline", {{0, 0, 1000}, {1, 0, 1000}}), nullptr, "ground");
    CHECK(
        surface["metrics"]["lengthMeters"].get<double>() ==
        Catch::Approx(drawingDistance(0, 0, 1, 0)).margin(1e-6));
}

TEST_CASE("Planar polygons retain a vertical frame and physical area", "[drawing][drawing-shape]")
{
    auto frame = DrawingFrame::horizontal({11, 48, 100});
    frame.v = glm::cross(frame.u, frame.v);  // local up
    auto point = [&](double x, double y)
    {
        return frame.global(x, y);
    };
    auto author = authored("polygon", {point(0, 0), point(100, 0), point(100, 50), point(0, 50)});
    auto shape = evaluateDrawingShape(author);
    REQUIRE_FALSE(shape["metrics"]["areaSquareMeters"].is_null());
    CHECK(shape["metrics"]["areaSquareMeters"].get<double>() == Catch::Approx(5000).margin(1e-4));
    CHECK(shape["metrics"]["perimeterMeters"].get<double>() == Catch::Approx(300).margin(1e-5));
    DrawingSource source("vertical");
    CHECK_NOTHROW(insertObject(source, author));
    CHECK_NOTHROW(source.replace(source.source()));
}

TEST_CASE(
    "Geographic cubic curves use one deterministic evaluator across the dateline",
    "[drawing][drawing-shape]")
{
    auto author = authored("polyline", {{179.9, 70, 100}, {-179.9, 70, 200}});
    author["curves"] = {{"0", {{179.95, 70.02, 140}, {-179.95, 70.02, 160}}}};
    author["measurements"] = {{"ticks", true}, {"intervalMeters", 1000}};
    auto shape = evaluateDrawingShape(author);
    CHECK(shape["geometry"]["type"] == "MultiLineString");
    CHECK(shape["metrics"]["lengthMeters"].get<double>() > drawingDistance(179.9, 70, -179.9, 70));
    CHECK(shape["decorations"].size() > 5);
    author["unit"] = "miles";
    auto miles = evaluateDrawingShape(author);
    CHECK(shape["geometry"] == miles["geometry"]);
    CHECK(shape["metrics"] == miles["metrics"]);
    DrawingSource source("curve");
    CHECK_NOTHROW(insertObject(source, author));
    auto root = Json::parse(source.source());
    root["features"][0]["geometry"]["coordinates"][0][0][0] = 179.8;
    CHECK_THROWS(source.replace(root.dump()));
}

TEST_CASE(
    "Polar coordinates remain measurable and serializable without false Mercator fills",
    "[drawing][drawing-shape]")
{
    auto author = authored("polygon", {{0, 89}, {120, 89}, {-120, 89}});
    author["measurements"] = {{"area", true}};
    auto result = evaluateDrawingShape(author, nullptr, "ground");
    REQUIRE_FALSE(result["metrics"]["areaSquareMeters"].is_null());
    CHECK(result["metrics"]["areaSquareMeters"].get<double>() > 1e9);
    DrawingSource source("polar");
    auto id = insertObject(source, author);
    CHECK(Json::parse(source.describe())["projectionLimited"] == true);
    CHECK(Json::parse(source.source())["features"][0]["erdblick:drawing"]["points"][0][1] == 89);
    CHECK(source.model()->at(0)->geom()->numGeometries() == 0);
    auto path = evaluateDrawingShape(authored("polyline", {{0, 90}, {0, 89.99}}));
    CHECK(path["metrics"]["lengthMeters"].get<double>() > 1000);
}

TEST_CASE(
    "Ordinary polygon holes share validity and preserve non-planar 3D data",
    "[drawing][drawing-shape]")
{
    Json outer = {{0, 0}, {2, 0}, {2, 2}, {0, 2}, {0, 0}},
         hole = {{.5, .5}, {.5, 1}, {1, 1}, {1, .5}, {.5, .5}};
    Json author = {{"version", 2}, {"kind", "ordinary"}, {"measurements", {{"area", true}}}};
    auto geometry = Json{{"type", "Polygon"}, {"coordinates", {outer, hole}}};
    auto result = evaluateDrawingShape(author, geometry, "ground");
    REQUIRE(result["metrics"]["areaSquareMeters"].is_number());
    CHECK(result["geometry"] == geometry);
    geometry["coordinates"][1] = {{3, 3}, {4, 3}, {4, 4}, {3, 4}, {3, 3}};
    CHECK(evaluateDrawingShape(author, geometry)["metrics"]["areaSquareMeters"].is_null());

    CHECK(evaluateDrawingShape(author, geometry)["metrics"]["areaSquareMeters"].is_null());
}

TEST_CASE(
    "Ordinary paths use coordinate-linear tangents and an ellipsoidal boundary integral",
    "[drawing][drawing-shape]")
{
    Json author = {{"version", 2}, {"kind", "ordinary"}};
    auto line = evaluateDrawingShape(
        author,
        {{"type", "LineString"}, {"coordinates", {{0, 60}, {30, 60}, {30, 70}}}},
        "ground");
    CHECK(line["metrics"]["anglesDegrees"][0].get<double>() == Catch::Approx(90).margin(1e-5));
    // Independent analytic ellipsoid surface integral for a latitude/longitude rectangle.
    constexpr double a = 6378137, f = 1 / 298.257223563, e2 = f * (2 - f);
    auto primitive = [](double degrees)
    {
        auto u = std::sin(degrees * std::numbers::pi / 180), e = std::sqrt(e2);
        return (u / (1 - e2 * u * u) + std::atanh(e * u) / e) / 2;
    };
    auto expected = a * a * (1 - e2) * (40 * std::numbers::pi / 180) *
        (primitive(70) - primitive(60));
    auto polygon = evaluateDrawingShape(
        author,
        {{"type", "Polygon"},
         {"coordinates", {{{-20, 60}, {20, 60}, {20, 70}, {-20, 70}, {-20, 60}}}}},
        "ground");
    REQUIRE(polygon["metrics"]["areaSquareMeters"].is_number());
    CHECK(
        polygon["metrics"]["areaSquareMeters"].get<double>() ==
        Catch::Approx(expected).epsilon(3e-8));

    auto missing = evaluateDrawingShape(
        author,
        {{"type", "LineString"}, {"coordinates", {{0, 60, 100}, {30, 60}, {30, 70, 200}}}});
    CHECK(missing["metrics"]["lengthMeters"].is_null());
    CHECK(missing["metrics"]["availability"]["length"]["reason"] == "missing_height");
}

TEST_CASE(
    "Native preparation keeps accepted reads and identity allocation unchanged until commit",
    "[drawing]")
{
    DrawingSource source("prepared");
    source.replace(R"({"type":"FeatureCollection","features":[]})");
    auto before = source.source(), checkpoint = source.checkpoint();
    auto revision = Json::parse(source.describe())["revision"];
    Json mutation = {
        {"type", "objects"},
        {"request",
         {{"revision", revision},
          {"operations",
           Json::array(
               {{{"type", "insert"},
                 {"feature",
                  {{"type", "Feature"},
                   {"geometry", {{"type", "Point"}, {"coordinates", {1, 2}}}},
                   {"properties", nullptr}}}}})}}}};
    source.stage(mutation.dump());
    CHECK(source.source() == before);
    CHECK(source.checkpoint() == checkpoint);
    CHECK(source.model()->size() == 0);
    source.cancelStage();
    CHECK_THROWS(source.commitStage());
    source.stage(mutation.dump());
    source.commitStage();
    CHECK(source.model()->size() == 1);
    CHECK(Json::parse(source.describe())["revision"] == revision.get<uint32_t>() + 1);
    CHECK(Json::parse(source.rows(0, 1))[0]["id"] == "1");
}

TEST_CASE("Quick branches page geometry and retain exact foreign numeric lexemes", "[drawing]")
{
    DrawingSource source("branches");
    source.replace(
        R"({"type":"Feature","id":9007199254740993,"geometry":{"type":"LineString","coordinates":[[0,0],[1,1],[2,2]]},"properties":{"exact":9007199254740993}})");
    auto id = Json::parse(source.rows(0, 1))[0]["id"];
    auto page = Json::parse(
        source.branch(Json{{"id", id}, {"path", "/geometry/coordinates"}, {"count", 2}}.dump()));
    REQUIRE(page["entries"].size() == 2);
    CHECK(page["nextOffset"] == 2);
    CHECK_FALSE(page["entries"][0].contains("text"));
    auto exact = Json::parse(source.branch(Json{{"id", id}, {"path", "/properties/exact"}}.dump()));
    CHECK(exact["text"] == "9007199254740993");
    auto root = Json::parse(source.branch(Json{{"id", id}}.dump()));
    CHECK_FALSE(root["object"]["feature"]["geometry"].contains("coordinates"));
    CHECK_THROWS(source.branch(Json{{"id", id}, {"revision", 0}}.dump()));
    auto handles = Json::parse(source.branch(Json{{"id", id}, {"editing", true}}.dump()));
    CHECK(handles["object"]["feature"]["geometry"]["coordinates"].size() == 3);
    CHECK_FALSE(handles["object"]["feature"]["properties"].contains("exact"));
    auto author = authored("polyline", {{0, 0}, {90, 60}});
    auto shape = evaluateDrawingShape(author);
    source.replace(Json{
        {"type", "Feature"},
        {"properties", Json::object()},
        {"geometry", shape["geometry"]},
        {"erdblick:drawing", shape["authoring"]}}
                       .dump());
    id = Json::parse(source.rows(0, 1))[0]["id"];
    handles = Json::parse(source.branch(Json{{"id", id}, {"editing", true}}.dump()));
    CHECK(handles["object"]["feature"]["geometry"].is_null());
    CHECK(handles["object"]["feature"]["erdblick:drawing"]["points"].size() == 2);
    CHECK(handles.dump().size() < 4096);
}

TEST_CASE(
    "Version 2 rejects obsolete authoring constraints without moving XYZ",
    "[drawing][drawing-shape]")
{
    auto author = authored("polygon", {{0, 0, 0}, {.01, 0, 100}, {0, .01, 0}});
    for (auto key : {"space", "plane", "interpolation"}) {
        auto invalid = author;
        invalid[key] = "obsolete";
        CHECK_THROWS(evaluateDrawingShape(invalid));
    }
    CHECK(evaluateDrawingShape(author)["authoring"]["points"] == author["points"]);
}

TEST_CASE("Closed-ring edits and authored identities survive undo and worker recovery", "[drawing]")
{
    DrawingSource source("ring-edit");
    auto id = insertObject(source, authored("polygon", {{0, 0}, {1, 0}, {1, 1}, {0, 1}}));
    auto initial = source.source();
    auto revision = [&]
    {
        return Json::parse(source.describe())["revision"];
    };
    source.editObjects(Json{
        {"revision", revision()},
        {"operations", Json::array({{{"type", "delete"}, {"id", id}}})}}
                           .dump());
    auto checkpoint = source.checkpoint();
    DrawingSource recovered("ring-edit");
    recovered.restore(source.source(), checkpoint);
    recovered.replace(initial);
    CHECK(Json::parse(recovered.rows(0, 1))[0]["id"] == id);
    source.replace(initial);
    source.editObjects(Json{
        {"revision", revision()},
        {"operations",
         Json::array(
             {{{"type", "convert"}, {"id", id}},
              {{"type", "set"},
               {"id", id},
               {"path", "/geometry/coordinates/0/0/0"},
               {"value",
                -.1}}})}}.dump());
    auto ring = Json::parse(source.source())["features"][0]["geometry"]["coordinates"][0];
    CHECK(ring.front() == ring.back());
    CHECK(ring[0][0] == -.1);
    auto before = source.source();
    CHECK_THROWS(source.editObjects(Json{
        {"revision", revision()},
        {"operations",
         Json::array({{{"type", "set"}, {"id", id}, {"path", "/propertiesOther"}, {"value", 42}}})}}
                                        .dump()));
    CHECK(source.source() == before);
}

TEST_CASE(
    "Authored annotations render native labels with object color, size and parent identity",
    "[drawing][drawing-shape]")
{
    std::ifstream input(std::string(ERDBLICK_TEST_STYLES_DIRECTORY) + "/drawing-style.yaml");
    std::string yaml((std::istreambuf_iterator<char>(input)), {});
    FeatureLayerStyle style{SharedUint8Array(yaml)};
    REQUIRE(style.validationReport()["valid"] == true);
    DrawingSource source("annotation-render");
    auto author = authored("annotation", {{11, 48, 123}});
    author["text"] = "Plain <b>Über</b>";
    author["fontSize"] = 24;
    auto id = insertObject(source, author);
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations",
         Json::array(
             {{{"type", "set"}, {"id", id}, {"path", "/properties/color"}, {"value", "#12ab78"}}})}}
                           .dump());
    auto plan =
        planStyleFilter(style, *source.model()->layerInfo(), FeatureStyleRule::NoHighlight, 7);
    REQUIRE(plan.valid);
    SharedUint8Array subset, schema, dictionary;
    source.filter(
        Json{
            {"filterId", "annotation"},
            {"generation", 1},
            {"channels", plan.toJsValue()["channels"]},
            {"bindings", {{"drawingColor", "#20a6d2"}}}}
            .dump(),
        subset);
    source.schema(schema);
    source.dictionary(dictionary);
    auto metadata = Json::parse(source.describe())["metadata"];
    TileLayerParser parser;
    parser.installMapSchema(schema, metadata["schemaId"]);
    parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
    parser.addFieldDict(dictionary);
    auto decoded = parser.readTileSubsetLayer(subset);
    TileSubsetLayerRenderer renderer(0, "annotation", style, FeatureStyleRule::NoHighlight, 7);
    renderer.addTileSubsetContribution(decoded, 1, 0, 1, 0, 1);
    renderer.run();
    auto bytes = renderer.renderPacketBytes();
    auto packet = GpuRenderPacketCodec::validate(bytes);
    REQUIRE(packet.labelCount == 1);
    auto read = [&]<class T>(size_t offset)
    {
        T value;
        std::memcpy(&value, bytes.data() + offset, sizeof(T));
        return value;
    };
    auto labelOffset = read.template operator()<uint32_t>(112);
    // These are the public packet ABI's label size and color fields.
    CHECK(read.template operator()<float>(labelOffset + 48) == 24);
    CHECK(read.template operator()<uint8_t>(labelOffset + 72) == 0x12);
    CHECK(read.template operator()<uint8_t>(labelOffset + 73) == 0xab);
    CHECK(read.template operator()<uint8_t>(labelOffset + 74) == 0x78);
    CHECK(source.model()->size() == 1);
    auto labelPick = read.template operator()<uint32_t>(labelOffset + 4);
    CHECK(labelPick < packet.pickCount);

    // A summary is the first decoration to need both host and entry filters.
    // Exercise the real style plan, including the first multi-segment total.
    source.replace(R"({"type":"FeatureCollection","features":[]})");
    const Json corners = {{0, .01}, {0, 0}, {.01, 0}};
    author = authored("polyline", corners);
    uint32_t expectedLabels = 1;
    float expectedOffset = 0;
    bool angle = false;
    SECTION("Angle sits inside its wedge")
    {
        author["measurements"] = {{"angles", true}, {"heightDelta", false}};
        angle = true;
    }
    SECTION("Polyline retains both segments and its offset total")
    {
        author["measurements"] = {{"distances", true}, {"total", true}, {"heightDelta", false}};
        expectedLabels = 3;
        expectedOffset = -14;
    }
    SECTION("Polygon summary sits directly on its center")
    {
        author = authored("polygon", corners);
        author["measurements"] = {{"area", true}, {"heightDelta", false}};
    }
    insertObject(source, author);
    source.filter(
        Json{
            {"filterId", "measured"},
            {"drawingViewport", {{"measurementSettings", author["measurements"]}}},
            {"generation", 1},
            {"channels", plan.toJsValue()["channels"]},
            {"bindings", {{"drawingColor", "#20a6d2"}}}}
            .dump(),
        subset);
    source.dictionary(dictionary);
    parser.addFieldDict(dictionary);
    TileSubsetLayerRenderer measured(0, "measured", style, FeatureStyleRule::NoHighlight, 7);
    measured.addTileSubsetContribution(parser.readTileSubsetLayer(subset), 1, 0, 1, 0, 1);
    measured.run();
    bytes = measured.renderPacketBytes();
    packet = GpuRenderPacketCodec::validate(bytes);
    REQUIRE(packet.streamCount > 0);
    REQUIRE(packet.labelCount == expectedLabels);
    labelOffset = read.template operator()<uint32_t>(112);
    if (angle)
        CHECK(read.template operator()<float>(labelOffset + 48) == 11);
    for (uint32_t i = 0; i < expectedLabels; ++i, labelOffset += 176) {
        CHECK(read.template operator()<float>(labelOffset + 52) == 0);
        CHECK(read.template operator()<float>(labelOffset + 56) == expectedOffset);
    }
}

TEST_CASE(
    "Constant-height ellipse retains its center and raw conversion preserves exact foreign IDs",
    "[drawing][drawing-shape]")
{
    auto author = authored("ellipse", {{11, 48, 100}, {11.001, 48.001, 100}});
    auto shape = evaluateDrawingShape(author);
    CHECK(shape["metrics"]["areaSquareMeters"].get<double>() > 20000);
    CHECK(shape["authoring"]["points"] == author["points"]);
    for (auto const& p : shape["geometry"]["coordinates"][0])
        CHECK(p[2] == 100);
    author["points"][1][2] = 110;
    CHECK_THROWS(evaluateDrawingShape(author));
    DrawingSource source("convert-draft");
    insertObject(source, authored("polyline", {{0, 0}, {1, 1}}));
    auto root = Json::parse(source.exportGeoJson(true));
    root["features"][0]["geometry"]["coordinates"][0][0] = .1;
    root["features"][0]["id"] = uint64_t{9007199254740993};
    auto converted = drawingToOrdinary(root.dump());
    CHECK_NOTHROW(source.replace(converted));
    auto feature = Json::parse(source.source())["features"][0];
    CHECK(feature["id"].get<uint64_t>() == uint64_t{9007199254740993});
    CHECK(feature["geometry"] == root["features"][0]["geometry"]);
    CHECK(feature["erdblick:drawing"]["kind"] == "ordinary");
}

TEST_CASE(
    "Interval markers are bounded per object and empty ordinary geometry remains editable",
    "[drawing][drawing-shape]")
{
    Json author = {
        {"version", 2},
        {"kind", "ordinary"},
        {"measurements", {{"ticks", true}, {"intervalMeters", 1}}}};
    auto result = evaluateDrawingShape(
        author,
        {{"type", "MultiLineString"}, {"coordinates", {{{0, 0}, {.01, 0}}, {{0, 1}, {.01, 1}}}}},
        "ground");
    CHECK(result["decorations"].size() <= 1000);
    CHECK(result["decorations"].size() > 0);
    CHECK(result["decorations"].back()["position"][1].get<double>() == Catch::Approx(1));
    CHECK(result["metrics"]["markerLimit"] == true);
    CHECK_NOTHROW(
        evaluateDrawingShape(author, {{"type", "LineString"}, {"coordinates", Json::array()}}));
}

TEST_CASE(
    "Drawing lines and vertical polygons render without a preview property and expose snap "
    "geometry",
    "[drawing][drawing-shape]")
{
    std::ifstream input(std::string(ERDBLICK_TEST_STYLES_DIRECTORY) + "/drawing-style.yaml");
    std::string yaml((std::istreambuf_iterator<char>(input)), {});
    FeatureLayerStyle style{SharedUint8Array(yaml)};
    DrawingFrame plane{{0, 0, 0}, {0, 1, 0}, {1, 0, 0}};
    Json points = Json::array();
    for (auto xy : std::vector<std::pair<double, double>>{{0, 0}, {100, 0}, {100, 50}, {0, 50}})
        points.push_back(plane.global(xy.first, xy.second));
    DrawingSource source("vertical-render");
    bool polygon = true;
    SECTION("vertical polygon")
    {
        polygon = true;
    }
    SECTION("line without preview metadata")
    {
        polygon = false;
    }
    auto author = authored(polygon ? "polygon" : "polyline", points);
    insertObject(source, author);
    auto plan =
        planStyleFilter(style, *source.model()->layerInfo(), FeatureStyleRule::NoHighlight, 7);
    REQUIRE(plan.valid);
    SharedUint8Array subset, schema, dictionary;
    source.filter(
        Json{
            {"filterId", "vertical"},
            {"generation", 1},
            {"channels", plan.toJsValue()["channels"]},
            {"bindings", {{"drawingColor", "#20a6d2"}}}}
            .dump(),
        subset);
    source.schema(schema);
    source.dictionary(dictionary);
    auto metadata = Json::parse(source.describe())["metadata"];
    TileLayerParser parser;
    parser.installMapSchema(schema, metadata["schemaId"]);
    parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
    parser.addFieldDict(dictionary);
    auto decoded = parser.readTileSubsetLayer(subset);
    bool snapFound = false;
    for (uint32_t channel = 0; channel < plan.toJsValue()["channels"].size(); ++channel) {
        auto parts = Json::parse(decoded.snapGeometry(channel, 0))["parts"];
        if (parts.empty())
            continue;
        snapFound = true;
        CHECK(parts[0]["points"] == author["points"]);
        for (size_t i = 1; i < parts.size(); ++i)
            CHECK(parts[i]["vertices"] == false);
    }
    CHECK(snapFound);
    TileSubsetLayerRenderer renderer(0, "vertical", style, FeatureStyleRule::NoHighlight, 7);
    renderer.addTileSubsetContribution(decoded, 1, 0, 1, 0, 1);
    renderer.run();
    auto bytes = renderer.renderPacketBytes();
    auto packet = GpuRenderPacketCodec::validate(bytes);
    auto read = [&]<class T>(size_t offset)
    {
        T value;
        std::memcpy(&value, bytes.data() + offset, sizeof(T));
        return value;
    };
    uint32_t triangles = 0, paths = 0;
    auto table = read.template operator()<uint32_t>(72);
    for (uint32_t i = 0; i < packet.streamCount; ++i)
        if (read.template operator()<uint16_t>(table + i * 48) ==
            static_cast<uint16_t>(GpuPrimitiveKind::SurfaceTriangle))
            triangles += read.template operator()<uint32_t>(table + i * 48 + 16);
    for (uint32_t i = 0; i < packet.streamCount; ++i)
        if (read.template operator()<uint16_t>(table + i * 48) ==
            static_cast<uint16_t>(GpuPrimitiveKind::PathSegment))
            paths += read.template operator()<uint32_t>(table + i * 48 + 16);
    if (polygon)
        CHECK(triangles >= 2);
    else
        CHECK(paths > 0);
}

TEST_CASE(
    "Unknown drawing authoring metadata stays inert during ordinary property edits",
    "[drawing]")
{
    DrawingSource source("future-authoring");
    source.replace(
        R"({"type":"Feature","id":9007199254740993,"geometry":{"type":"Point","coordinates":[1,2]},"properties":{},"erdblick:drawing":{"version":"future","kind":"new-shape"}})");
    auto row = Json::parse(source.rows(0, 1))[0];
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations",
         Json::array(
             {{{"type", "set"},
               {"id", row["id"]},
               {"path", "/properties/name"},
               {"value", "Edited"}}})}}
                           .dump());
    auto feature = Json::parse(source.source())["features"][0];
    CHECK(feature["erdblick:drawing"]["version"] == "future");
    CHECK(feature["geometry"]["coordinates"] == Json::array({1, 2, 0}));
    CHECK(feature["id"].get<uint64_t>() == uint64_t{9007199254740993});
}

TEST_CASE("Large polygon area validation stays bounded without changing geometry", "[drawing]")
{
    Json ring = Json::array();
    for (size_t i = 0; i < 8193; ++i) {
        double angle = i * 2 * std::numbers::pi / 8193;
        ring.push_back({0.01 * std::cos(angle), 0.01 * std::sin(angle)});
    }
    ring.push_back(ring.front());
    Json geometry = {{"type", "Polygon"}, {"coordinates", Json::array({ring})}};
    auto result = Json::parse(drawingEvaluate(Json{
        {"measurementBasis", "ground"},
        {"authoring", {{"version", 2}, {"kind", "ordinary"}}},
        {"geometry", geometry}}.dump()));
    CHECK(result["geometry"] == geometry);
    CHECK(result["metrics"]["areaSquareMeters"].is_null());
    CHECK(result["metrics"]["warning"].get<std::string>().find("8,192") != std::string::npos);
}

TEST_CASE(
    "Imported identities survive first structured edits, undo, redo and recovery",
    "[drawing]")
{
    DrawingSource source("imported-history");
    std::string original =
        R"({"type":"FeatureCollection","features":[{"type":"Feature","id":7,"geometry":{"type":"Point","coordinates":[1,2,123]},"properties":{}},{"type":"Feature","id":7,"geometry":{"type":"Point","coordinates":[3,4,456]},"properties":{}}]})";
    source.replace(original);
    auto rows = Json::parse(source.rows(0, 10));
    auto edit = Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations",
         Json::array(
             {{{"type", "set"},
               {"id", rows[0]["id"]},
               {"path", "/geometry/coordinates/0"},
               {"value", 5}}})}};
    source.editObjects(edit.dump());
    auto changed = source.source();
    source.replace(original);
    CHECK(Json::parse(source.rows(0, 10))[0]["id"] == rows[0]["id"]);
    CHECK(Json::parse(source.rows(0, 10))[1]["id"] == rows[1]["id"]);
    source.replace(changed);
    CHECK(Json::parse(source.rows(0, 10))[1]["id"] == rows[1]["id"]);
    DrawingSource recovered("imported-history");
    recovered.restore(changed, source.checkpoint());
    recovered.replace(original);
    CHECK(Json::parse(recovered.rows(0, 10))[0]["id"] == rows[0]["id"]);
    CHECK(Json::parse(recovered.rows(0, 10))[1]["id"] == rows[1]["id"]);
}

TEST_CASE(
    "Duplicate external IDs inserted by the first edit retain every native identity",
    "[drawing]")
{
    DrawingSource source("duplicate-insert");
    Json feature = {
        {"type", "Feature"},
        {"id", 7},
        {"geometry", {{"type", "Point"}, {"coordinates", {1, 2}}}},
        {"properties", Json::object()}};
    auto original =
        Json{{"type", "FeatureCollection"}, {"features", Json::array({feature, feature})}}.dump();
    source.replace(original);
    auto before = Json::parse(source.rows(0, 10));
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations", Json::array({{{"type", "insert"}, {"feature", feature}}})}}
                           .dump());
    auto changed = source.source(), checkpoint = source.checkpoint();
    auto after = Json::parse(source.rows(0, 10));
    REQUIRE(after.size() == 3);
    source.replace(original);
    CHECK(Json::parse(source.rows(0, 10)) == before);
    source.replace(changed);
    CHECK(Json::parse(source.rows(0, 10)) == after);
    DrawingSource recovered("duplicate-insert");
    recovered.restore(changed, checkpoint);
    recovered.replace(original);
    CHECK(Json::parse(recovered.rows(0, 10)) == before);
    recovered.replace(changed);
    CHECK(Json::parse(recovered.rows(0, 10)) == after);
    recovered.append(3, 4, "new");
    CHECK(Json::parse(recovered.rows(0, 10))[3]["id"] != after[2]["id"]);
}

TEST_CASE("Polar crossing lines retain their visible portions and interpolated height", "[drawing]")
{
    DrawingSource source("polar-line");
    Json coordinates = {{10, 80, 100}, {19, 89, 190}, {28, 80, 280}};
    source.replace(Json{{"type", "LineString"}, {"coordinates", coordinates}}.dump());
    auto display = source.model()->toJson()["features"][0]["geometry"];
    REQUIRE(display["type"] == "GeometryCollection");
    REQUIRE(display["geometries"].size() == 2);
    double boundary = 85.0511287798066;
    auto first = display["geometries"][0]["coordinates"],
         second = display["geometries"][1]["coordinates"];
    CHECK(first[0] == coordinates[0]);
    CHECK(first.back()[1].get<double>() == Catch::Approx(boundary).margin(1e-10));
    CHECK(first.back()[2].get<double>() == Catch::Approx(100 + (boundary - 80) * 10).margin(1e-8));
    CHECK(second.back() == coordinates[2]);
    CHECK(Json::parse(source.source())["coordinates"] == coordinates);
    source.replace(R"({"type":"LineString","coordinates":[[0,-89],[0,89]]})");
    display = source.model()->toJson()["features"][0]["geometry"];
    CHECK(display["coordinates"][0][1].get<double>() == Catch::Approx(-boundary).margin(1e-10));
    CHECK(display["coordinates"].back()[1].get<double>() == Catch::Approx(boundary).margin(1e-10));
}

TEST_CASE("Drawing bounds include ordinary long segments and explicit dateline splits", "[drawing]")
{
    DrawingSource source("line-bounds");
    source.replace(R"({"type":"LineString","coordinates":[[-170,0],[170,1]]})");
    CHECK(Json::parse(source.describe())["bounds"] == Json::array({-170, 0, 170, 1}));
    auto id = Json::parse(source.rows(0, 1))[0]["id"].get<std::string>();
    CHECK(
        Json::parse(source.object(id))["presentation"]["bounds"] == Json::array({-170, 0, 170, 1}));
    source.replace(
        R"({"type":"MultiLineString","coordinates":[[[170,0],[180,1]],[[-180,1],[-170,2]]]})");
    CHECK(Json::parse(source.describe())["bounds"] == Json::array({170, 0, 190, 2}));
    source.replace(R"({"type":"LineString","coordinates":[[-180,0],[180,1]]})");
    auto bounds = Json::parse(source.describe())["bounds"];
    CHECK(bounds[2].get<double>() - bounds[0].get<double>() == 360);
}

TEST_CASE("Interval dots and ticks leave measurement labels unchanged", "[drawing][drawing-shape]")
{
    auto line = authored("polyline", {{11, 48}, {11.01, 48}, {11.01, 48.01}});
    line["measurements"] = {{"distances", true}, {"angles", true}, {"intervalMeters", 100}};
    const auto labels = evaluateDrawingShape(line).at("decorations");
    REQUIRE_FALSE(labels.empty());
    for (auto role : {"point", "tick"}) {
        line["measurements"]["ticks"] = true;
        line["measurements"]["marker"] = role;
        const auto shape = evaluateDrawingShape(line);
        Json other = Json::array();
        size_t markers = 0;
        for (auto const& item : shape.at("decorations")) {
            if (item.at("role") == role) {
                ++markers;
                CHECK(item.at("text") == "");
            } else {
                other.push_back(item);
            }
        }
        CHECK(markers >= 10);
        CHECK(other == labels);
    }
}

TEST_CASE(
    "Visible markers span the far end and ticks are physical perpendicular strokes",
    "[drawing][drawing-shape]")
{
    Json author = {
        {"version", 2},
        {"kind", "polyline"},
        {"points", {{0, 0}, {1, 0}}},
        {"measurements", {{"ticks", true}, {"marker", "tick"}, {"intervalMeters", 10}}}};
    auto shape = evaluateDrawingShape(author);
    auto far = drawingMarkerDecorations(
        shape["markerPaths"],
        author,
        {{"west", .99}, {"south", -.001}, {"width", .01}, {"height", .002}, {"metersPerPixel", 1}});
    REQUIRE(!far["decorations"].empty());
    CHECK(far["decorations"].size() <= 1000);
    for (auto const& marker : far["decorations"]) {
        CHECK(marker["position"][0].get<double>() >= .99);
        REQUIRE(marker.contains("line"));
        CHECK(
            marker["line"][0][0].get<double>() ==
            Catch::Approx(marker["line"][1][0].get<double>()).margin(1e-9));
        CHECK(marker["line"][0][1].get<double>() > marker["line"][1][1].get<double>());
        CHECK(marker["text"] == "");
    }
    auto distant = drawingMarkerDecorations(
        shape["markerPaths"],
        author,
        {{"west", 0}, {"south", -.1}, {"width", 1}, {"height", .2}, {"metersPerPixel", 100}});
    CHECK(distant["limited"] == true);
    CHECK(distant["decorations"].size() < far["decorations"].size() * 2);
    CHECK(shape["authoring"]["measurements"]["intervalMeters"] == 10);
}

TEST_CASE(
    "Native curve subdivision preserves shape and reindexes unaffected controls",
    "[drawing][drawing-shape]")
{
    Json author = {
        {"version", 2},
        {"kind", "polyline"},
        {"points", {{0, 0}, {.01, 0}, {.02, 0}}},
        {"curves", {{"0", {{.003, .002}, {.007, .002}}}, {"1", {{.013, 0}, {.017, 0}}}}}};
    auto before = evaluateDrawingShape(author);
    auto split = editDrawingControls(author, {{"type", "insertVertex"}, {"index", 0}});
    REQUIRE(split["points"].size() == 4);
    CHECK(split["curves"].contains("2"));
    auto after = evaluateDrawingShape(split);
    CHECK(
        after["metrics"]["lengthMeters"].get<double>() ==
        Catch::Approx(before["metrics"]["lengthMeters"].get<double>()).margin(.01));
    auto removed = editDrawingControls(split, {{"type", "deleteVertex"}, {"index", 1}});
    CHECK(removed["points"].size() == 3);
    CHECK(removed["curves"].contains("1"));
    CHECK(!removed["curves"].contains("0"));
    DrawingSource source("exact-leaf");
    source.replace(R"({"type":"Feature","geometry":null,"properties":{"number":1}})");
    auto row = Json::parse(source.rows(0, 1))[0];
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations",
         Json::array(
             {{{"type", "setExact"},
               {"id", row["id"]},
               {"path", "/properties/number"},
               {"text", "9007199254740993"}}})}}
                           .dump());
    CHECK(
        Json::parse(source.source())["features"][0]["properties"]["number"].get<uint64_t>() ==
        uint64_t{9007199254740993});
}

TEST_CASE(
    "Freehand filtering removes jitter with bounded deviation and exact endpoints",
    "[drawing]")
{
    Json points = Json::array();
    for (int i = 0; i <= 400; ++i)
        points.push_back({i * .000025, i == 0 || i == 400 ? 0.0 : std::sin(i * 1.7) * .000003});
    Json author = {{"version", 2}, {"kind", "polyline"}, {"points", points}};
    for (auto& p : points)
        p.push_back(0);
    author["points"] = points;
    auto filtered = filterDrawingStroke(author, 1.5);
    CHECK(filtered["points"].size() < points.size() / 10);
    CHECK(filtered["points"].front() == points.front());
    CHECK(filtered["points"].back() == points.back());
    for (size_t i = 0; i < points.size(); i += 5) {
        auto nearest = Json::parse(drawingEvaluate(
            Json{{"action", "segment"}, {"authoring", filtered}, {"position", points[i]}}.dump()));
        CHECK(nearest["distanceMeters"].get<double>() <= 1.5);
    }
    // Verify that stroke reduction is persisted in the source.
    DrawingSource source("stroke");
    source.replace(R"({"type":"FeatureCollection","features":[]})");
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations",
         Json::array(
             {{{"type", "insert"},
               {"strokeToleranceMeters", 1.5},
               {"feature",
                {{"type", "Feature"},
                 {"geometry", nullptr},
                 {"properties", Json::object()},
                 {"erdblick:drawing", author}}}}})}}
                           .dump());
    auto stored = Json::parse(source.source())["features"][0];
    CHECK(stored["erdblick:drawing"]["points"] == filtered["points"]);
    CHECK(!stored["erdblick:drawing"].contains("strokeToleranceMeters"));
    CHECK_THROWS(filterDrawingStroke(author, 0));
    CHECK_THROWS(filterDrawingStroke(author, 50001));
}

TEST_CASE(
    "Freehand filtering preserves corners, loops, physical height and dateline coordinates",
    "[drawing]")
{
    Json corners = {{0, 0}, {.001, 0}, {.001, .001}, {0, .001}, {0, 0}};
    for (auto& p : corners)
        p.push_back(0);
    Json author = {{"version", 2}, {"kind", "polyline"}, {"points", corners}};
    CHECK(filterDrawingStroke(author, 1)["points"] == corners);
    Json vertical = Json::array();
    for (int i = 0; i <= 100; ++i)
        vertical.push_back({10, 20, i * 2.0});
    author["points"] = vertical;
    auto result = filterDrawingStroke(author, .25);
    REQUIRE(result["points"].size() == 2);
    CHECK(result["points"][0] == vertical[0]);
    CHECK(result["points"][1] == vertical.back());
    Json crossing = Json::array();
    for (int i = 0; i <= 100; ++i) {
        auto lon = 179.99 + i * .0002;
        if (lon > 180)
            lon -= 360;
        crossing.push_back({lon, 85.0});
    }
    for (auto& p : crossing)
        p.push_back(0);
    author["points"] = crossing;
    result = filterDrawingStroke(author, 1);
    CHECK(result["points"].size() < 10);
    CHECK(result["points"][0] == crossing[0]);
    CHECK(result["points"].back() == crossing.back());
    author["points"] = {{0, 0}, {0, 0}, {0, 0}};
    CHECK(filterDrawingStroke(author, 1)["points"].size() == 2);
    author["points"] = {{0, 89}, {90, 90}, {180, 89}};
    CHECK_NOTHROW(filterDrawingStroke(author, 1));
}

TEST_CASE("Segment diamonds use native curve midpoints and independent heights", "[drawing]")
{
    Json author =
        {{"version", 2}, {"kind", "polyline"}, {"points", {{179, 0}, {-179, 0}, {-178, 0}}}};
    auto handles = Json::parse(drawingEvaluate(Json{
        {"action", "segment-handles"},
        {"authoring", author}}.dump()));
    REQUIRE(handles.size() == 2);
    CHECK(std::abs(handles[0][0].get<double>()) == Catch::Approx(180));
    auto plane = DrawingFrame::horizontal({10, 20, 100});
    auto global = [&](double x, double y)
    {
        return plane.global(x, y);
    };
    author["points"] = {global(0, 0), global(100, 0)};
    author["curves"] = {{"0", {global(0, 100), global(100, 100)}}};
    handles = Json::parse(drawingEvaluate(Json{
        {"action", "segment-handles"},
        {"authoring", author}}.dump()));
    auto local = plane.local(handles[0]);
    CHECK(local[0] == Catch::Approx(50).margin(.001));
    CHECK(local[1] == Catch::Approx(75).margin(.001));
    CHECK(local[2] == Catch::Approx(0).margin(.001));
}

TEST_CASE("Local XY geometry normalizes ground height for snapping", "[drawing][drawing-surface]")
{
    DrawingSource source("height-provenance");
    source.replace(R"({"type":"FeatureCollection","features":[
        {"type":"Feature","geometry":{"type":"Point","coordinates":[11,48]},"properties":{}},
        {"type":"Feature","geometry":{"type":"Point","coordinates":[11,48,125]},"properties":{}}
    ]})");
    SharedUint8Array subset, schema, dictionary;
    source.filter(
        R"({"filterId":"height","generation":1,"channels":[{"channelId":"points","scope":"feature","geometryTypes":1}]})",
        subset);
    source.schema(schema);
    source.dictionary(dictionary);
    auto metadata = Json::parse(source.describe())["metadata"];
    TileLayerParser parser;
    parser.installMapSchema(schema, metadata["schemaId"]);
    parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
    parser.addFieldDict(dictionary);
    auto decoded = parser.readTileSubsetLayer(subset);
    CHECK(
        Json::parse(decoded.snapGeometry(0, 0))["parts"][0]["points"][0] ==
        Json::array({11, 48, 0}));
    CHECK(
        Json::parse(decoded.snapGeometry(0, 1))["parts"][0]["points"][0] ==
        Json::array({11, 48, 125}));
}

TEST_CASE(
    "One XYZ source supports independent ground and physical measurements",
    "[drawing][drawing-shape]")
{
    DrawingSource source("basis");
    auto author = authored("polyline", {{11, 48, 100}, {11, 48, 200}, {11.001, 48, 200}});
    author["measurements"] =
        {{"distances", true}, {"angles", true}, {"ticks", true}, {"intervalMeters", 25}};
    auto id = insertObject(source, author), before = source.source();
    auto ground = Json::parse(source.object(id, "ground")),
         physical = Json::parse(source.object(id, "physical"));
    CHECK(ground["measurementBasis"] == "ground");
    CHECK(physical["measurementBasis"] == "physical");
    CHECK(
        ground["metrics"]["lengthMeters"].get<double>() ==
        Catch::Approx(drawingDistance(11, 48, 11.001, 48)).margin(1e-5));
    CHECK(
        physical["metrics"]["lengthMeters"].get<double>() >
        ground["metrics"]["lengthMeters"].get<double>() + 99.99);
    CHECK(ground["metrics"]["anglesDegrees"][0].is_null());
    CHECK(physical["metrics"]["anglesDegrees"][0].get<double>() == Catch::Approx(90).margin(.001));
    CHECK(ground["feature"] == physical["feature"]);
    CHECK(source.source() == before);
    auto branch =
        Json::parse(source.branch(Json{{"id", id}, {"measurementBasis", "ground"}}.dump()));
    CHECK(branch["object"]["metrics"]["lengthMeters"] == ground["metrics"]["lengthMeters"]);
    CHECK(branch["object"]["measurementBasis"] == "ground");
    CHECK(ground["presentation"]["heightBounds"] == Json::array({100, 200}));
}

TEST_CASE(
    "Vertical polygons have zero footprint and positive physical area",
    "[drawing][drawing-surface]")
{
    auto author = authored("polygon", {{0, 0, 0}, {.001, 0, 0}, {.001, 0, 50}, {0, 0, 50}});
    auto ground = evaluateDrawingShape(author, nullptr, "ground"),
         physical = evaluateDrawingShape(author);
    REQUIRE(ground["metrics"]["areaSquareMeters"].is_number());
    CHECK(ground["metrics"]["areaSquareMeters"] == 0);
    CHECK(physical["metrics"]["areaSquareMeters"].get<double>() > 5500);
    CHECK(ground["geometry"] == physical["geometry"]);
    CHECK_FALSE(physical["authoring"].contains("plane"));
    CHECK_FALSE(physical["authoring"].contains("space"));
}

TEST_CASE(
    "Measurement policy cannot change sampled curves or their XYZ controls",
    "[drawing][drawing-shape]")
{
    auto author = authored("polyline", {{179.9, 70, 100}, {-179.9, 70, 500}});
    author["curves"] = {{"0", {{179.95, 70.02, 200}, {-179.95, 70.02, 800}}}};
    author["measurements"] = {{"distances", true}, {"ticks", true}, {"intervalMeters", 1000}};
    auto ground = evaluateDrawingShape(author, nullptr, "ground"),
         physical = evaluateDrawingShape(author);
    CHECK(ground["geometry"] == physical["geometry"]);
    CHECK(ground["authoring"]["points"] == physical["authoring"]["points"]);
    CHECK(
        physical["metrics"]["lengthMeters"].get<double>() >
        ground["metrics"]["lengthMeters"].get<double>());
    CHECK(ground["decorations"] != physical["decorations"]);
}

TEST_CASE("XYZ normalization drops affected XY bboxes and preserves foreign values", "[drawing]")
{
    DrawingSource source("canonical-bounds");
    source.replace(
        R"({"type":"FeatureCollection","bbox":[1,2,1,2],"features":[{"type":"Feature","bbox":[1,2,1,2],"properties":{"bbox":[7,8],"integer":9007199254740993},"geometry":{"type":"GeometryCollection","bbox":[1,2,1,2],"geometries":[{"type":"Point","coordinates":[1,2],"bbox":[1,2,1,2]}]}}]})");
    auto root = Json::parse(source.source()), feature = root["features"][0],
         geometry = feature["geometry"];
    CHECK_FALSE(root.contains("bbox"));
    CHECK_FALSE(feature.contains("bbox"));
    CHECK_FALSE(geometry.contains("bbox"));
    CHECK_FALSE(geometry["geometries"][0].contains("bbox"));
    CHECK(geometry["geometries"][0]["coordinates"] == Json::array({1, 2, 0}));
    CHECK(feature["properties"]["bbox"] == Json::array({7, 8}));
    CHECK(feature["properties"]["integer"].get<uint64_t>() == uint64_t{9007199254740993});
}

TEST_CASE(
    "Simultaneous viewport subscriptions share both measurement bases without duplicate totals",
    "[drawing]")
{
    DrawingSource source("per-view-labels");
    auto author = authored("polyline", {{11, 48, 100}, {11, 48, 200}});
    author["measurements"] = {{"distances", true}, {"ticks", false}};
    SECTION("accepted geometry")
    {
        insertObject(source, author);
    }
    SECTION("first live segment")
    {
        author["points"] = {{11, 48, 100}};
        source.preview(Json{
            {"authoring", author},
            {"cursor", {11, 48, 200}},
            {"measurementSettings", author["measurements"]},
            {"visible", true},
            {"color", "#20a6d2"},
            {"measurementBasis",
             "ground"}}.dump());
    }
    auto before = source.source();
    std::ifstream input(std::string(ERDBLICK_TEST_STYLES_DIRECTORY) + "/drawing-style.yaml");
    FeatureLayerStyle style{SharedUint8Array(
        std::string((std::istreambuf_iterator<char>(input)), std::istreambuf_iterator<char>()))};
    auto plan =
        planStyleFilter(style, *source.model()->layerInfo(), FeatureStyleRule::NoHighlight, 7);
    REQUIRE(plan.valid);
    auto filtered = [&](char const* basis)
    {
        SharedUint8Array subset, schema, dictionary;
        source.filter(
            Json{
                {"filterId", "basis"},
                {"generation", 1},
                {"channels", plan.toJsValue()["channels"]},
                {"drawingViewport", {{"measurementBasis", basis}, {"measurementSettings", author["measurements"]}}},
                {"bindings", {{"drawingColor", "#20a6d2"}}}}
                .dump(),
            subset);
        source.schema(schema);
        source.dictionary(dictionary);
        auto metadata = Json::parse(source.describe())["metadata"];
        TileLayerParser parser;
        parser.installMapSchema(schema, metadata["schemaId"]);
        parser.setDataSourceInfo(SharedUint8Array(Json::array({metadata}).dump()));
        parser.addFieldDict(dictionary);
        return parser.readTileSubsetLayer(subset).toJson();
    };
    auto ground = filtered("ground"), physical = filtered("physical");
    INFO(ground);
    INFO(physical);
    CHECK(ground.find("2D 0.00 m") != std::string::npos);
    CHECK(physical.find("3D 100.00 m") != std::string::npos);
    CHECK(ground.find("total") == std::string::npos);
    CHECK(physical.find("total") == std::string::npos);
    CHECK(ground == physical);
    CHECK(filtered("ground") == ground);
    CHECK(filtered("physical") == physical);
    CHECK(source.source() == before);
}

TEST_CASE(
    "World-scale drawings persist only controls and full exports reimport compactly",
    "[drawing][drawing-export]")
{
    Json regional = Json::array(), pen = Json::array();
    for (int i = 0; i < 19; ++i)
        regional.push_back({10 + i * .001, 48 + (i % 3) * .001, i * 2});
    for (int i = 0; i < 10; ++i)
        pen.push_back({11 + i * .0001, 48 + (i % 2) * .0001, 0});
    Json authors = {
        authored("point", {{0, 0, 4}}),
        authored("annotation", {{1, 1, 100}}),
        authored("polygon", {{10, 48, 1}, {10.001, 48, 3}, {10, 48.001, 9}}),
        authored("ellipse", {{10, 40, 9}, {10.001, 40.001, 9}}),
        authored("polyline", {{11, 48, 100}, {130, 55, 300}, {-80, 20, 0}, {-60, -30, 20}}),
        authored("polyline", regional),
        authored("polyline", {{0, 0, 0}, {.002, 0, 10}, {.002, .002, 20}}),
        authored("polyline", pen)};
    authors[1]["text"] = "Survey label";
    authors[6]["curves"] = {{"0", {{.0005, .001, 4}, {.0015, .001, 8}}}};
    Json features = Json::array();
    for (size_t i = 0; i < authors.size(); ++i)
        features.push_back(
            {{"type", "Feature"},
             {"geometry", nullptr},
             {"id", uint64_t{9007199254740993} + i},
             {"erdblick:object", "object-" + std::to_string(i)},
             {"erdblick:drawing", authors[i]},
             {"properties", {{"name", "Object " + std::to_string(i)}, {"color", "#20a6d2"}}}});
    DrawingSource source("compact-world");
    source.replace(Json{
        {"type", "FeatureCollection"},
        {"foreign", uint64_t{18446744073709551615ULL}},
        {"features",
         features}}.dump());
    auto compact = source.source(), summary = source.describe(), checkpoint = source.checkpoint();
    REQUIRE(compact.size() < 10 * 1024);
    CHECK(source.exportGeoJson(false) == compact);
    auto rows = Json::parse(source.rows(0, 100));
    REQUIRE(rows.size() == 8);
    CHECK(rows[4]["vertexCount"].get<size_t>() > 10000);
    CHECK(rows[2]["geometryType"] == "Polygon");
    Json measurements = Json::array();
    for (auto const& row : rows) {
        auto id = row["id"].get<std::string>();
        measurements.push_back(
            {Json::parse(source.object(id))["metrics"],
             Json::parse(source.object(id, "ground"))["metrics"]});
    }
    auto full = source.exportGeoJson(true);
    CHECK(full.size() > 100 * compact.size());
    auto exported = Json::parse(full);
    for (size_t i = 0; i < authors.size(); ++i) {
        auto const& feature = exported["features"][i];
        CHECK(feature["geometry"].is_object());
        CHECK(feature["erdblick:drawing"] == authors[i]);
        CHECK_FALSE(feature["erdblick:drawing"].contains("surface"));
    }
    CHECK(source.source() == compact);
    CHECK(source.describe() == summary);
    CHECK(source.checkpoint() == checkpoint);
    source.replace(full);
    CHECK(Json::parse(source.source()) == Json::parse(compact));
    for (size_t i = 0; i < rows.size(); ++i) {
        auto id = rows[i]["id"].get<std::string>();
        CHECK(Json::parse(source.object(id))["metrics"] == measurements[i][0]);
        CHECK(Json::parse(source.object(id, "ground"))["metrics"] == measurements[i][1]);
    }
    auto id = rows[4]["id"];
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations",
         Json::array(
             {{{"type", "set"}, {"id", id}, {"path", "/properties/name"}, {"value", "Renamed"}}})}}
                           .dump());
    CHECK(source.source().size() < 10 * 1024);
    DrawingSource recovery("compact-world");
    recovery.restore(source.source(), source.checkpoint());
    CHECK(recovery.source() == source.source());
    auto mismatched = exported;
    mismatched["features"][0]["geometry"]["coordinates"][2] = 999;
    CHECK_THROWS(source.replace(mismatched.dump()));
}

TEST_CASE(
    "Complete geometry preserves dateline XYZ and polar polygons while conversion stays explicit",
    "[drawing][drawing-export]")
{
    for (auto const& author : Json::array(
             {authored("polyline", {{179.9, 10, 30}, {-179.9, 10.1, 130}}),
              authored("polygon", {{179.9, 10, 30}, {-179.9, 10, 60}, {-179.9, 10.1, 90}}),
              authored("polygon", {{0, 89, 10}, {120, 89, 20}, {-120, 89, 30}}),
              authored("polygon", {{0, -89, 10}, {-120, -89, 20}, {120, -89, 30}})}))
    {
        DrawingSource source("compact-geography");
        auto id = insertObject(source, author);
        auto full = Json::parse(source.exportGeoJson(true));
        auto const& geometry = full["features"][0]["geometry"];
        CHECK(geometry == evaluateDrawingShape(author)["geometry"]);
        auto bounds = Json::parse(source.describe())["bounds"];
        REQUIRE(bounds.is_array());
        CHECK(Json::parse(source.object(id))["presentation"]["bounds"].is_array());
        if (std::abs(author["points"][0][1].get<double>()) < 85)
            CHECK(bounds[2].get<double>() - bounds[0].get<double>() < 1);
        auto positions = [&](auto&& self, Json const& value) -> void
        {
            if (!value.is_array())
                return;
            if (!value.empty() && value[0].is_number()) {
                CHECK(value.size() == 3);
                return;
            }
            for (auto const& child : value)
                self(self, child);
        };
        positions(positions, geometry["coordinates"]);
        auto before = source.source();
        source.replace(full.dump());
        CHECK(source.source() == before);
        auto converted = drawingToOrdinary(before);
        CHECK(converted.find("\n  ") != std::string::npos);
        CHECK(Json::parse(converted)["features"][0]["geometry"] == geometry);
        source.editObjects(Json{
            {"revision", Json::parse(source.describe())["revision"]},
            {"operations", Json::array({{{"type", "convert"}, {"id", id}}})}}
                               .dump());
        CHECK(Json::parse(source.source())["features"][0]["geometry"] == geometry);
        source.replace(before);
        CHECK(source.source() == before);
    }
}

TEST_CASE(
    "Full export without controls remains ordinary geometry and foreign extensions survive",
    "[drawing][drawing-export]")
{
    DrawingSource source("compact-import");
    insertObject(source, authored("polyline", {{0, 0, 10}, {.1, .1, 20}}));
    auto full = Json::parse(source.exportGeoJson(true));
    full["features"][0].erase("erdblick:drawing");
    full["features"][0]["foreign"] = {{"points", {1, 2, 3}}, {"surface", "keep"}};
    auto ordinary = full["features"][0];
    auto unknown = ordinary;
    unknown["erdblick:drawing"] = {{"version", 999}, {"kind", "polyline"}, {"surface", "foreign"}};
    full["features"].push_back(unknown);
    full["features"]
        .push_back({{"type", "Feature"}, {"geometry", nullptr}, {"properties", nullptr}});
    source.replace(full.dump());
    CHECK(Json::parse(source.source()) == full);
    CHECK(Json::parse(source.exportGeoJson(true)) == full);
    CHECK(Json::parse(source.rows(0, 3))[0]["vertexCount"].get<size_t>() > 2);
}

TEST_CASE("Complete export limits do not invalidate compact source", "[drawing][drawing-export]")
{
    // Foreign root data occupies the byte budget without requiring a million-point fixture.
    Json feature = {
        {"type", "Feature"},
        {"properties", nullptr},
        {"geometry", nullptr},
        {"erdblick:drawing", authored("polyline", {{0, 0, 0}, {1, 1, 100}})}};
    Json root = {
        {"type", "FeatureCollection"},
        {"features", {feature}},
        {"foreign", std::string(32U * 1024U * 1024U - 1024U, 'x')}};
    auto text = root.dump();
    REQUIRE(text.size() < 32U * 1024U * 1024U);
    DrawingSource source("export-limit");
    source.replace(text);
    auto before = source.describe();
    CHECK_THROWS_WITH(
        source.exportGeoJson(true),
        "Export: complete geometry exceeds 32 MiB; export compact drawing controls instead");
    CHECK(source.source() == text);
    CHECK(source.exportGeoJson(false) == text);
    CHECK(source.describe() == before);
}

TEST_CASE(
    "Accepted numeric payloads survive presentation edits and staged cancellation",
    "[drawing][drawing-reuse]")
{
    DrawingSource source("reuse");
    Json root = {{"type", "FeatureCollection"}, {"features", Json::array()}};
    for (int i = 0; i < 8; ++i)
        root["features"].push_back(
            {{"type", "Feature"},
             {"geometry", nullptr},
             {"erdblick:object", std::to_string(i)},
             {"properties", Json::object()},
             {"erdblick:drawing",
              authored(
                  "polyline",
                  {{11, 48, 20}, {11.001, 48, 40}, {11.002, 48.001, 80}, {11.003, 48, 30}})}});
    source.replace(root.dump());
    auto id = Json::parse(source.rows(0, 1))[0]["id"];
    auto metrics = Json::parse(source.object(id))["metrics"];
    auto ground = Json::parse(source.object(id, "ground"))["metrics"];
    auto change = [&](Json operations)
    {
        return Json{
            {"revision", Json::parse(source.describe())["revision"]},
            {"operations", operations}}
            .dump();
    };
    auto edits = Json::array(
        {{{"type", "set"}, {"id", id}, {"path", "/properties/color"}, {"value", "#ff0000"}}});
    source.editObjects(change(edits));
    auto stats = Json::parse(source.describe())["evaluationStats"];
    CHECK(stats["evaluatedObjects"] == 0);
    CHECK(stats["reusedObjects"] == 8);
    CHECK(stats["evaluatedSegments"] == 0);
    CHECK(Json::parse(source.object(id, "ground"))["metrics"] == ground);
    edits = {
        {{"type", "set"},
         {"id", id},
         {"path", "/erdblick:drawing/measurements"},
         {"value", {{"enabled", true}}}}};
    source.editObjects(change(edits));
    stats = Json::parse(source.describe())["evaluationStats"];
    CHECK(stats["evaluatedObjects"] == 0);
    CHECK(stats["evaluatedSurfaces"] == 0);
    CHECK(Json::parse(source.object(id))["metrics"]["lengthMeters"] == metrics["lengthMeters"]);
    CHECK(source.model()->at(0)->attributeLayers()->size() > 0);
    edits = {
        {{"type", "set"},
         {"id", id},
         {"path", "/erdblick:drawing/points/1"},
         {"value", {11.001, 48, 50}}}};
    const auto before = source.source();
    source.stage(Json{{"type", "objects"}, {"request", Json::parse(change(edits))}}.dump());
    CHECK(source.source() == before);
    source.cancelStage();
    CHECK(source.source() == before);
    CHECK(
        Json::parse(source.object(id, "ground"))["metrics"]["lengthMeters"] ==
        ground["lengthMeters"]);
    source.editObjects(change(edits));
    stats = Json::parse(source.describe())["evaluationStats"];
    CHECK(stats["evaluatedObjects"] == 1);
    CHECK(stats["reusedObjects"] == 7);
    CHECK(stats["evaluatedSegments"] == 2);
    CHECK(stats["reusedSegments"] == 1);
    CHECK(Json::parse(source.object(id))["metrics"]["lengthMeters"] != metrics["lengthMeters"]);
    CHECK(Json::parse(source.source())["features"][0]["geometry"].is_null());
}

TEST_CASE(
    "JSON formatting changes whitespace without rounding or rewriting literal tokens",
    "[drawing][drawing-format]")
{
    const std::string input =
        "\xef\xbb\xbf{\"id\":9007199254740993,\"exponent\":1.2300e+04,\"zero\":-0,\"text\":"
        "\"caf\\u00e9 \\\" [] {}\",\"empty\":[],\"nested\":{\"values\":[1,2]}}";
    auto result = Json::parse(drawingFormatJson(input));
    auto text = result["text"].get<std::string>();
    CHECK_FALSE(result["formatLimited"].get<bool>());
    CHECK(text.starts_with("\xef\xbb\xbf{\n  \"id\": 9007199254740993"));
    CHECK(text.find("1.2300e+04") != std::string::npos);
    CHECK(text.find(": -0") != std::string::npos);
    CHECK(text.find("caf\\u00e9") != std::string::npos);
    CHECK(text.find("\"empty\": []") != std::string::npos);
    CHECK(Json::parse(text) == Json::parse(input));
    CHECK(Json::parse(drawingFormatJson(text))["text"] == text);
    CHECK_THROWS(drawingFormatJson("{\"unfinished\":"));
    CHECK_THROWS(drawingFormatJson("{\"duplicate\":1,\"duplicate\":2}"));
}

TEST_CASE(
    "Enabling measurements reuses an imported polygon's valid surface and retains fill",
    "[drawing][drawing-reuse]")
{
    DrawingSource source("ordinary-surface");
    source.replace(
        R"({"type":"Feature","geometry":{"type":"Polygon","coordinates":[[[11,48,100],[11.001,48,110],[11,48.001,120],[11,48,100]]]},"properties":{}})");
    auto id = Json::parse(source.rows(0, 1))[0]["id"].get<std::string>();
    auto plain = source.model();
    REQUIRE(plain->at(0)->geom()->numGeometries() > 0);
    auto author = Json{
        {"version", 2},
        {"kind", "ordinary"},
        {"measurements", {{"area", true}, {"perimeter", true}}}};
    source.editObjects(Json{
        {"revision", Json::parse(source.describe())["revision"]},
        {"operations", Json::array({{{"type", "author"}, {"id", id}, {"value", author}}})}}
                           .dump());
    auto measured = Json::parse(source.object(id));
    CHECK(measured["metrics"]["areaSquareMeters"].get<double>() > 0);
    CHECK_FALSE(measured["metrics"].contains("warning"));
    CHECK(Json::parse(source.describe())["evaluationStats"]["evaluatedSegments"] == 0);
    bool mesh = false;
    source.model()->at(0)->geom()->forEachGeometry(
        [&](auto const& geometry)
        {
            if (geometry->geomType() == mapget::GeomType::Mesh)
                mesh = true;
            return true;
        });
    CHECK(mesh);
}

TEST_CASE(
    "Formatting expansion keeps valid source when indentation would exceed the byte limit",
    "[drawing][drawing-format]")
{
    const std::string source = "{\"x\":\"" + std::string(32 * 1024 * 1024 - 9, 'x') + "\"}";
    auto result = Json::parse(drawingFormatJson(source));
    CHECK(result["formatLimited"] == true);
    CHECK(result["text"] == source);
}

TEST_CASE(
    "Paired measurement labels use logical segments and retain independent display choices",
    "[drawing][drawing-final]")
{
    DrawingSource source("paired-measurements");
    auto author = authored("polyline", {{11, 48, 100}, {11, 48, 200}});
    author["measurements"] = {
        {"enabled", true},
        {"distances", true},
        {"angles", true},
        {"area", true},
        {"perimeter", true},
        {"ground", true},
        {"physical", true},
        {"heightDelta", true},
        {"total", true},
        {"ticks", false}};
    auto id = insertObject(source, author);
    auto read = Json::parse(source.object(id, "both"));
    CHECK(read["metrics"].is_null());
    CHECK(read["metricsByBasis"]["ground"]["lengthMeters"] == 0);
    CHECK(read["metricsByBasis"]["physical"]["lengthMeters"].get<double>() == Catch::Approx(100));
    auto policy = author.at("measurements");
    auto tags = [&](std::string const& target = "")
    {
        auto page = Json::parse(source.branch(Json{
            {"id", id}, {"controls", true}, {"measurements", true},
            {"measurementSettings", policy}, {"targetPath", target}}.dump()));
        return page.at("measurementTags");
    };
    CHECK(tags() == Json::array({Json{{"key", "3D total"}, {"value", "100.00 m"}},
                                 Json{{"key", "2D total"}, {"value", "0.00 m"}}}));
    CHECK(tags("segment/0").empty());
    CHECK(tags("/erdblick:drawing/points/0").empty());
    CHECK(read["feature"]["erdblick:drawing"]["measurements"] == Json{{"enabled", true}});
    auto original = source.source();
    policy["physical"] = false;
    CHECK(tags() == Json::array({Json{{"key", "2D total"}, {"value", "0.00 m"}}}));
    policy["total"] = false;
    CHECK(tags().empty());
    policy["total"] = true;
    policy["distances"] = false;
    CHECK(tags().empty());
    CHECK(source.source() == original);

    author["points"].push_back({11.001, 48, 150});
    auto shape = evaluateDrawingShape(author);
    CHECK(shape["labelValues"][1]["heightDelta"] == 50);
    CHECK(shape["decorations"].dump().find("Δh +50.00 m") != std::string::npos);
    author["points"].push_back({11.002, 48, 80});
    CHECK(evaluateDrawingShape(author)["labelValues"][2]["heightDelta"] == -20);
    author["kind"] = "polygon";
    author["points"][1] = {11, 48.001, 200};
    CHECK(evaluateDrawingShape(author)["labelValues"][3]["heightDelta"] == 0);
}

TEST_CASE("Kilometer labels convert display quantities without rescaling geometry", "[drawing]")
{
    CHECK(drawingMeasurementLabel(1000, "kilometers") == "1.0000 km");
    CHECK(drawingMeasurementLabel(250000, "kilometers", true) == "0.2500 km²");
    auto line = authored("polyline", {{11, 48, 100}, {11, 48, 1100}});
    line["measurements"] = {{"enabled", true}, {"distances", true}, {"ticks", true},
                            {"intervalMeters", 100}};
    auto meters = evaluateDrawingShape(line);
    line["unit"] = "kilometers";
    auto kilometers = evaluateDrawingShape(line);
    CHECK(meters["geometry"] == kilometers["geometry"]);
    CHECK(meters["metrics"] == kilometers["metrics"]);
    const auto text = kilometers["decorations"].dump();
    CHECK(text.find("3D 1.0000 km") != std::string::npos);
    CHECK(text.find("Δh +1.0000 km") != std::string::npos);
    CHECK(text.find("0.5000 km") == std::string::npos);
    CHECK(meters["decorations"].size() == kilometers["decorations"].size());
}

TEST_CASE("Live preview uses the shared interval settings in both projections", "[drawing]")
{
    DrawingSource source("live-markers");
    auto line = authored("polyline", {{11, 48, 0}});
    line["measurements"] = {{"enabled", true}};
    Json request = {
        {"authoring", line}, {"cursor", {11.001, 48, 10}},
        {"visible", true}, {"color", "#ff0000"},
        {"measurementSettings", {{"heightDelta", false}, {"intervalMeters", 10}}}};
    for (auto basis : {"ground", "physical"}) {
        request["measurementBasis"] = basis;
        for (bool ticks : {false, true, false}) {
            request["measurementSettings"]["ticks"] = ticks;
            source.preview(request.dump());
            REQUIRE(source.model()->size() == 1);
            CHECK((source.model()->at(0)->attributeLayers()->size() > 0) == ticks);
        }
    }
}

TEST_CASE("Polygon helpers obey shared perimeter, area and basis switches", "[drawing][drawing-final]")
{
    DrawingSource source("polygon-totals");
    auto polygon = authored(
        "polygon", {{11, 48, 0}, {11.001, 48.001, 5}, {11, 48.001, 8}, {11.001, 48, 3}});
    polygon["measurements"] = {{"enabled", true}};
    auto id = insertObject(source, polygon);
    Json policy = {{"ground", true}, {"physical", false}, {"area", true}, {"perimeter", true}};
    auto helper = [&]
    {
        return Json::parse(source.branch(Json{
            {"id", id}, {"controls", true}, {"measurements", true},
            {"measurementSettings", policy}}.dump()));
    };
    auto initial = helper();
    REQUIRE(initial["measurementTags"].size() == 1);
    CHECK(initial["measurementTags"][0]["key"] == "2D perimeter");
    CHECK(initial["measurementWarnings"].size() == 1);
    policy["area"] = false;
    auto perimeterOnly = helper();
    CHECK(perimeterOnly["measurementTags"] == initial["measurementTags"]);
    CHECK(perimeterOnly["measurementWarnings"].empty());
    policy["perimeter"] = false;
    CHECK(helper()["measurementTags"].empty());
}

TEST_CASE(
    "Staged editor checkpoint restores IDs without rewinding accepted revision or identity "
    "allocation",
    "[drawing][drawing-final]")
{
    DrawingSource source("editor-checkpoint");
    source.replace(
        R"({"type":"FeatureCollection","features":[{"type":"Feature","id":18446744073709551615,"properties":{"name":"Before editor"},"geometry":{"type":"Point","coordinates":[11,48,1]}}]})");
    auto before = source.source(), checkpoint = source.checkpoint();
    auto original = Json::parse(source.rows(0, 10))[0]["id"];
    source.replace(
        R"({"type":"FeatureCollection","features":[{"type":"Feature","properties":{"name":"Raw replacement"},"geometry":{"type":"Point","coordinates":[12,49,2]}}]})");
    auto changed = source.source();
    auto revision = Json::parse(source.describe())["revision"];
    source.stage(Json{{"type", "replace"}, {"text", before}, {"checkpoint", checkpoint}}.dump());
    CHECK(source.source() == changed);
    source.cancelStage();
    CHECK(source.source() == changed);
    source.stage(Json{{"type", "replace"}, {"text", before}, {"checkpoint", checkpoint}}.dump());
    source.commitStage();
    CHECK(source.source() == before);
    CHECK(Json::parse(source.rows(0, 10))[0]["id"] == original);
    CHECK(Json::parse(source.describe())["revision"].get<uint32_t>() > revision.get<uint32_t>());
    CHECK(source.source().find("18446744073709551615") != std::string::npos);
    CHECK(
        Json::parse(source.checkpoint())["nextId"].get<std::string>() >
        Json::parse(checkpoint)["nextId"].get<std::string>());
}

TEST_CASE("Polygon summary and helper rows use the shape independently of map visibility", "[drawing][drawing-final]")
{
    DrawingSource source("polygon-rows");
    auto polygon = authored("polygon", {{179.99, 0, 10}, {-179.99, 0, 10},
                                        {-179.99, .02, 10}, {179.99, .02, 10}});
    polygon["measurements"] = {{"enabled", false}};
    auto center = evaluateDrawingShape(polygon)["summaryPosition"];
    CHECK(std::abs(center[0].get<double>()) == Catch::Approx(180).margin(1e-6));
    CHECK(center[1].get<double>() == Catch::Approx(.01).margin(1e-6));
    CHECK(center[2] == 10);
    auto id = insertObject(source, polygon);
    Json policy = {{"physical", false}, {"ground", true}, {"area", true},
                   {"angles", true}, {"distances", true}};
    auto page = [&](std::string const& path) {
        return Json::parse(source.branch(Json{
            {"id", id}, {"controls", true}, {"measurements", true},
            {"measurementSettings", policy}, {"targetPath", path}}.dump()));
    };
    auto all = page("");
    CHECK(all["measurementTags"][0]["key"] == "2D area");
    CHECK(all["entries"][0]["measurementTags"][0]["key"] == "2D angle");
    CHECK(all["entries"][7]["measurementTags"][0]["key"] == "2D length");
    auto edge = page("segment/3");
    CHECK(edge["measurementTags"].empty());
    CHECK(edge["entries"][0]["measurementTags"] == all["entries"][7]["measurementTags"]);
    policy["angles"] = false;
    policy["distances"] = false;
    CHECK_FALSE(page("")["entries"][0].contains("measurementTags"));
    CHECK_FALSE(page("")["entries"][7].contains("measurementTags"));
}
