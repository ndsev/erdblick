#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>
#include "erdblick/style-authoring.h"
#include "erdblick/style-filter-plan.h"
#include "erdblick/subset-renderer.h"
#include "mapget/model/featurelayer-filter.h"
#include "mapget/model/validity.h"

using namespace erdblick;

namespace {

/** Builds two ranges, an attribute without validity, and two excluded matches. */
mapget::PartitionFeatureLayer::Ptr searchStyleSource(bool includeSingleValueAttributes = true, bool elevated = false)
{
    auto info = mapget::LayerInfo::fromJson(nlohmann::json::parse(R"json({
        "layerId":"Road", "type":"Features", "featureTypes":[
          {"name":"Road","uniqueIdCompositions":[[{"partId":"id","datatype":"U32"}]]},
          {"name":"Other","uniqueIdCompositions":[[{"partId":"id","datatype":"U32"}]]}
        ]
    })json"));
    auto strings = std::make_shared<mapget::StringPool>("StyleSearch");
    auto source = std::make_shared<mapget::PartitionFeatureLayer>(
        mapget::TileId::fromWgs84(11., 48., 13), "StyleSearch", "Map", info, strings);
    for (auto type : {"Road", "Other"}) {
        auto feature = source->newFeature(type, {{"id", int64_t{1}}});
        auto line = feature->geom()->newGeometry(mapget::GeomType::Line, 5, true);
        for (int i = 0; i < 5; ++i) line->append({11. + i * .001, 48., elevated ? double(i*i) : 0.});
        auto layer = feature->attributeLayers()->newLayer("rules");
        auto speed = layer->newAttribute("speed");
        speed->addField("speedLimitKmh", source->newValue(int64_t{90}));
        auto nested = source->newObject();
        nested->addField("speedLimitKmh", source->newValue(int64_t{100}));
        speed->addField("details", nested);
        speed->validity()->newRange(mapget::Validity::BufferOffset, int32_t{1}, int32_t{2});
        speed->validity()->newRange(mapget::Validity::BufferOffset, int32_t{3}, int32_t{4});
        if (!includeSingleValueAttributes) continue;
        auto whole = layer->newAttribute("speed");
        whole->addField("speedLimitKmh", source->newValue(int64_t{100}));
        auto slow = layer->newAttribute("speed");
        slow->addField("speedLimitKmh", source->newValue(int64_t{20}));
    }
    return source;
}

}

TEST_CASE("Saved attribute membership renders its matched validity ranges", "[erdblick.style-authoring]")
{
    auto source = searchStyleSource();
    std::string query = "speedLimitKmh > 80";
    size_t expected = 3;
    bool enabled = true;
    SECTION("all validities and no-validity fallback") {}
    SECTION("one matching validity") { query += " and $hasValidity and $validityIndex == 1"; expected = 1; }
    SECTION("disabled option") { enabled = false; expected = 0; }
    SECTION("multi-valued wildcard query") { query = "**.speedLimitKmh > 80"; }

    auto text = std::string(R"yaml(
name: Saved attribute search
version: 2
category: search
options: [{id: showSearchStyle, type: bool, default: true}]
rules:
  - scope: attribute
    geometry: line
    color: red
    width: 4
    attribute-filter: showSearchStyle == true and (any($name == "speed") and any()yaml")
        + query + R"yaml() and any($feature.typeId == "Road"))
)yaml";
    FeatureLayerStyle style{SharedUint8Array(text)};
    REQUIRE(style.isValid());
    auto plan = planStyleFilter(style, *source->layerInfo(), FeatureStyleRule::NoHighlight, FeatureStyleRule::kMaximumLod);
    REQUIRE(plan.valid);
    REQUIRE(plan.channels.size() == 1);
    mapget::FeatureLayerFilterRequest request{
        .filterId_ = "saved-search",
        .generation_ = 1,
        .channels_ = plan.channels,
        .bindings_ = {{"showSearchStyle", enabled}}
    };
    auto filtered = request.filter(*source);
    REQUIRE(filtered);
    REQUIRE(*filtered);
    auto channel = (*filtered)->at(0);
    REQUIRE(channel->attributeValidityEntryCount() == expected);
    channel->forEachAttributeValidityEntry([&](auto const& entry) {
        entry->geometry()->forEachGeometry([&](auto const& geometry) {
            auto points = geometry->toSelfContained().points_;
            if (!entry->hasValidity()) {
                CHECK(points.size() == 5);
            } else {
                REQUIRE(points.size() == 2);
                auto first = entry->validityIndex() == 0 ? 1 : 3;
                CHECK(points.front().x == Catch::Approx(11. + first * .001).margin(1e-8));
                CHECK(points.back().x == Catch::Approx(11. + (first + 1) * .001).margin(1e-8));
            }
            return true;
        });
        return true;
    });
    TileSubsetLayerRenderer renderer(0, "Features:Map:Road:0", style,
        static_cast<int>(FeatureStyleRule::NoHighlight), FeatureStyleRule::kMaximumLod);
    renderer.addTileSubsetContribution(TileSubsetLayer(*filtered), 1U, 0U, 0U, 0U, 1U);
    renderer.run();
    CHECK((renderer.vertexCount() > 0) == (expected > 0));
}

TEST_CASE("A lone multivalued attribute predicate projects one renderer value", "[erdblick.style-authoring]")
{
    auto source = searchStyleSource(false);
    FeatureLayerStyle style{SharedUint8Array(std::string(R"yaml(
name: Wildcard search
version: 2
rules:
  - scope: attribute
    geometry: line
    attribute-filter: any(**.speedLimitKmh)
    color: blue
)yaml"))};
    REQUIRE(style.isValid());
    auto plan = planStyleFilter(style, *source->layerInfo(), FeatureStyleRule::NoHighlight, FeatureStyleRule::kMaximumLod);
    REQUIRE(plan.valid);
    mapget::FeatureLayerFilterRequest request{.filterId_ = "wildcard", .generation_ = 1, .channels_ = plan.channels};
    auto filtered = request.filter(*source);
    REQUIRE(filtered);
    REQUIRE(*filtered);
    REQUIRE((*filtered)->at(0)->attributeValidityEntryCount() == 4);
    TileSubsetLayerRenderer renderer(0, "Features:Map:Road:0", style,
        static_cast<int>(FeatureStyleRule::NoHighlight), FeatureStyleRule::kMaximumLod);
    renderer.addTileSubsetContribution(TileSubsetLayer(*filtered), 1U, 0U, 0U, 0U, 1U);
    renderer.run();
    CHECK(renderer.vertexCount() > 0);
}

TEST_CASE("Authoring geometry choices agree with native acceptance", "[erdblick.style-authoring]")
{
    for (auto const& geometry : styleAuthoringEnumValues("rule", "geometry")) {
        FeatureLayerStyle style{SharedUint8Array(std::string("name: Choice\nversion: 2\nrules: [{geometry: ") + geometry + "}]\n")};
        INFO(geometry);
        CHECK(style.isValid());
    }
    FeatureLayerStyle invalid{SharedUint8Array(std::string("name: Invalid\nversion: 2\nrules: [{geometry: invented}]\n"))};
    CHECK_FALSE(invalid.isValid());
}

TEST_CASE("Shape-point rule branches reject options that require an attribute or relation entry",
          "[erdblick.style-authoring][shapepoint]")
{
    auto accepts = [](std::string const& branch) {
        FeatureLayerStyle style{SharedUint8Array(
            "name: Vertices\nversion: 2\nrules:\n  - scope: shapepoint\n    geometry: line\n    all-of:\n      - " +
            branch + "\n")};
        return style.isValid();
    };
    CHECK(accepts("color: blue"));
    CHECK(accepts("point-filter: $pointIndex == 2"));
    CHECK_FALSE(accepts("relation-line-geometry: centers"));
    CHECK_FALSE(accepts("attribute-validity-geom: required"));
}

TEST_CASE("Only a top-level shape-point attribute rule can bind a point-series field",
          "[erdblick.style-authoring][shapepoint-attribute]")
{
    const auto accepts = [](std::string const& rule) {
        FeatureLayerStyle style{SharedUint8Array("name: Readings\nversion: 2\nrules:\n  - " + rule + "\n")};
        return style.isValid();
    };
    CHECK(accepts("scope: shapepoint-attribute\n    attribute-type: 'CURV.*'\n"
                  "    attribute-layer-type: '.*Adas.*'\n    geometry: line"));
    CHECK(accepts("scope: shapepoint-attribute\n    attribute-point-series-field: curvature\n    geometry: line"));
    CHECK_FALSE(accepts("scope: shapepoint-attribute\n    attribute-point-series-field: ''"));
    CHECK_FALSE(accepts("scope: shapepoint\n    attribute-point-series-field: curvature"));
    CHECK_FALSE(accepts("scope: feature\n    attribute-point-series-field: curvature"));
    CHECK_FALSE(accepts("scope: shapepoint-attribute\n    first-of:\n"
                        "      - attribute-point-series-field: curvature"));
}

TEST_CASE("A style can select original vertices before sending them to the renderer",
          "[erdblick.style-authoring][shapepoint]")
{
    auto source = searchStyleSource();
    FeatureLayerStyle style{SharedUint8Array(std::string(R"yaml(
name: Third vertex
version: 2
rules:
  - type: Road
    scope: shapepoint
    geometry: line
    point-filter: $pointIndex == 2
    color: blue
)yaml"))};
    REQUIRE(style.isValid());
    auto plan = planStyleFilter(style, *source->layerInfo(), FeatureStyleRule::NoHighlight, FeatureStyleRule::kMaximumLod);
    REQUIRE(plan.valid);
    REQUIRE(plan.channels.size() == 1);
    REQUIRE(plan.channels[0].entryFilter_ == "$pointIndex == 2");
    auto result = mapget::FeatureLayerFilterRequest{.filterId_ = "third", .generation_ = 1, .channels_ = plan.channels}.filter(*source);
    REQUIRE(result);
    REQUIRE(*result);
    auto entries = (*result)->at(0);
    REQUIRE(entries->shapePointEntryCount() == 1);
    CHECK(entries->shapePointEntryAt(0)->pointIndex() == 2);
}

TEST_CASE("Snapping returns the clipped attribute XYZ instead of its full host geometry", "[drawing][drawing-snap]")
{
    auto source=searchStyleSource(false,true);
    FeatureLayerStyle style{SharedUint8Array(std::string(R"yaml(
name: Elevated validity
version: 2
rules:
  - scope: attribute
    geometry: line
    attribute-filter: $name == "speed" and $feature.typeId == "Road"
    color: blue
)yaml"))};
    auto plan=planStyleFilter(style,*source->layerInfo(),FeatureStyleRule::NoHighlight,FeatureStyleRule::kMaximumLod);
    REQUIRE(plan.valid);
    mapget::FeatureLayerFilterRequest request{.filterId_="snap",.generation_=1,.channels_=plan.channels};
    auto filtered=request.filter(*source);REQUIRE(filtered);REQUIRE(*filtered);
    TileSubsetLayer layer(*filtered);
    const auto first=nlohmann::json::parse(layer.snapGeometry(0,0))["parts"];
    REQUIRE(first.size()==1);REQUIRE(first[0]["points"].size()==2);
    CHECK(first[0]["points"][0][2].get<double>()==Catch::Approx(1));
    CHECK(first[0]["points"][1][2].get<double>()==Catch::Approx(4));
    CHECK(first[0]["points"][0][0].get<double>()==Catch::Approx(11.001));
    const auto second=nlohmann::json::parse(layer.snapGeometry(0,1))["parts"];
    CHECK(second[0]["points"][0][2].get<double>()==Catch::Approx(9));
    CHECK(second[0]["points"][1][2].get<double>()==Catch::Approx(16));

    auto drawing=source->newObject();
    drawing->addField("heightState",source->newValue(std::string("absent")));
    source->at(0)->attributes()->addField("drawing",drawing);
    auto& channel=request.channels_[0];
    const auto slot=channel.featureFields_.size();
    channel.featureFields_.push_back("attributes.drawing.heightState");
    channel.entryFields_.resize(slot+1,"'present'");
    filtered=request.filter(*source);REQUIRE(filtered);REQUIRE(*filtered);
    TileSubsetLayer unknown(*filtered);
    const auto xy=nlohmann::json::parse(unknown.snapGeometry(0,0))["parts"];
    REQUIRE(xy.size()==1);CHECK(xy[0]["points"][0].size()==2);
}

TEST_CASE("Snap refinement exports surface availability without copying mesh triangles", "[drawing][drawing-snap]")
{
    auto source = searchStyleSource();
    auto mesh = source->at(0)->geom()->newGeometry(mapget::GeomType::Mesh, 21000, true);
    for (int i = 0; i < 7000; ++i) {
        mesh->append({11,48,100}); mesh->append({11.001,48,130}); mesh->append({11,48.001,110});
    }
    FeatureLayerStyle style{SharedUint8Array(std::string(R"yaml(
name: Source refinement
version: 2
rules:
  - geometry: [line, mesh]
    color: blue
)yaml"))};
    auto plan = planStyleFilter(style, *source->layerInfo(), FeatureStyleRule::NoHighlight, FeatureStyleRule::kMaximumLod);
    REQUIRE(plan.valid);
    auto filtered = mapget::FeatureLayerFilterRequest{.filterId_="surface", .generation_=1, .channels_=plan.channels}.filter(*source);
    REQUIRE(filtered); REQUIRE(*filtered);
    TileSubsetLayer layer(*filtered);
    const auto text = layer.snapGeometry(0,0);
    const auto result = nlohmann::json::parse(text);
    CHECK(result["surface"] == true);
    CHECK(result["surfaceHasHeight"] == true);
    REQUIRE(result["parts"].size() == 1);
    CHECK(result["parts"][0]["points"].size() == 5);
    CHECK(text.size() < 1000);
}
