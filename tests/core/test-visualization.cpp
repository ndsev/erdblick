#include <array>
#include <catch2/catch_test_macros.hpp>

#include <catch2/matchers/catch_matchers_string.hpp>
#include "erdblick/geo/point-conversion.h"
#include "erdblick/geometry.h"
#include "erdblick/inspection.h"
#include "erdblick/parser.h"
#include "erdblick/rule.h"
#include "erdblick/testdataprovider.h"
#include "erdblick/visualization.h"
#include "mapget/model/point.h"
#include "mapget/model/sourcedatareference.h"
#include "mapget/model/sourceinfo.h"
#include "mapget/model/stringpool.h"
#include "mapget/model/subsetlayer.h"
#include "nlohmann/json.hpp"

#include <algorithm>
#include <bit>
#include <cmath>
#include <filesystem>
#include <fstream>
#include <functional>
#include <limits>
#include <map>
#include <set>
#include <sstream>
#include <variant>

using namespace erdblick;

namespace {
std::shared_ptr<mapget::LayerInfo> relationTestLayerInfo()
{
    return mapget::LayerInfo::fromJson(nlohmann::json::parse(R"json(
    {
        "layerId": "RelationLayer",
        "type": "Features",
        "featureTypes": [
            {
                "name": "Diamond",
                "uniqueIdCompositions": [[
                    {"partId": "areaId", "datatype": "STR"},
                    {"partId": "diamondId", "datatype": "U32"}
                ]]
            },
            {
                "name": "PointOfInterest",
                "uniqueIdCompositions": [[
                    {"partId": "areaId", "datatype": "STR"},
                    {"partId": "pointId", "datatype": "U32"}
                ]]
            }
        ]
    })json"));
}

std::shared_ptr<mapget::LayerInfo> lineTestLayerInfo()
{
    return mapget::LayerInfo::fromJson(nlohmann::json::parse(R"json(
    {
        "layerId": "LineLayer",
        "type": "Features",
        "featureTypes": [
            {
                "name": "Way",
                "uniqueIdCompositions": [[
                    {"partId": "wayId", "datatype": "U32"}
                ]]
            }
        ]
    })json"));
}

/** Build an object-backed layer whose container identifier spans the full unsigned domain. */
std::shared_ptr<mapget::LayerInfo> objectInspectionLayerInfo()
{
    return mapget::LayerInfo::fromJson(nlohmann::json::parse(R"json(
    {
        "layerId": "Road",
        "type": "Features",
        "partitionKind": "object",
        "tileAssociationLevel": 13,
        "featureTypes": [
            {
                "name": "Road",
                "uniqueIdCompositions": [[
                    {"partId": "tileId", "datatype": "U64"},
                    {"partId": "roadId", "datatype": "U32"}
                ]]
            }
        ]
    })json"));
}

/** Serializes a minimal datasource string-pool update for parser cache tests. */
SharedUint8Array serializedStringPool(std::string const& stringPoolId, std::string const& dynamicEntry)
{
    mapget::StringPool pool(stringPoolId);
    pool.emplace(dynamicEntry);
    std::ostringstream stream;
    auto writeResult = pool.write(stream, 0);
    REQUIRE(writeResult);
    return SharedUint8Array(stream.str());
}

/** Build a schema-backed layer with one range attribute field used by search-scope inference tests. */
nlohmann::json speedLimitLayerInfoJson(std::string const& layerId, std::string const& featureType, std::string const& attrLayerName)
{
    auto schema = nlohmann::json{
        {"$schema", "http://json-schema.org/draft-07/schema#"},
        {"oneOf", nlohmann::json::array({{{"$ref", "#/$defs/Feature"}}})},
        {"$defs", {
            {"Feature", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "Feature"},
                    {"featureType", featureType}
                }},
                {"properties", {
                    {"typeId", {{"const", featureType}}},
                    {"properties", {{"$ref", "#/$defs/FeatureProperties"}}}
                }}
            }},
            {"FeatureProperties", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "FeatureProperties"},
                    {"featureType", featureType}
                }},
                {"properties", {
                    {"layer", {{"$ref", "#/$defs/AttributeLayerMap"}}}
                }}
            }},
            {"AttributeLayerMap", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "AttributeLayerMap"},
                    {"featureType", featureType}
                }},
                {"properties", {
                    {attrLayerName, {{"$ref", "#/$defs/RulesLayer"}}}
                }}
            }},
            {"RulesLayer", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "AttributeContainer"}
                }},
                {"properties", {
                    {"SPEED_LIMIT_METRIC", {{"$ref", "#/$defs/SpeedLimitMetric"}}}
                }}
            }},
            {"SpeedLimitMetric", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "Attribute"},
                    {"attributeTypeCode", "SPEED_LIMIT_METRIC"}
                }},
                {"properties", {
                    {"_sourceData", {
                        {"type", "array"},
                        {"items", {
                            {"type", "object"},
                            {"properties", {
                                {"address", {{"type", "integer"}}}
                            }}
                        }}
                    }},
                    {"attributeValue", {{"$ref", "#/$defs/SpeedLimitMetricValue"}}},
                    {"conditions", {
                        {"type", "object"},
                        {"properties", {
                            {"conditionValue", {{"type", "integer"}}}
                        }}
                    }},
                    {"properties", {
                        {"type", "object"},
                        {"properties", {
                            {"propertyValue", {{"type", "integer"}}}
                        }}
                    }},
                    {"references", {
                        {"type", "object"},
                        {"properties", {
                            {"referenceValue", {{"type", "integer"}}}
                        }}
                    }},
                    {"validity", {
                        {"type", "object"},
                        {"properties", {
                            {"validityValue", {{"type", "integer"}}}
                        }}
                    }}
                }}
            }},
            {"SpeedLimitMetricValue", {
                {"type", "object"},
                {"properties", {
                    {"speedLimitKmh", {{"type", "number"}}}
                }}
            }}
        }}
    };

    return {
        {"layerId", layerId},
        {"type", "Features"},
        {"featureTypes", nlohmann::json::array({
            {
                {"name", featureType},
                {"uniqueIdCompositions", nlohmann::json::array({
                    nlohmann::json::array({{{"partId", "id"}, {"datatype", "U32"}}})
                })}
            }
        })},
        {"featureModelSchema", std::move(schema)}
    };
}

/** Build a Classic-style schema where SPEED_LIMIT exposes speedLimit directly on the attribute object. */
nlohmann::json classicSpeedLimitLayerInfoJson()
{
    auto schema = nlohmann::json{
        {"$schema", "http://json-schema.org/draft-07/schema#"},
        {"oneOf", nlohmann::json::array({{{"$ref", "#/$defs/Feature"}}})},
        {"$defs", {
            {"Feature", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "Feature"},
                    {"featureType", "Link"}
                }},
                {"properties", {
                    {"typeId", {{"const", "Link"}}},
                    {"properties", {{"$ref", "#/$defs/FeatureProperties"}}}
                }}
            }},
            {"FeatureProperties", {
                {"type", "object"},
                {"properties", {
                    {"layer", {{"$ref", "#/$defs/AttributeLayerMap"}}}
                }}
            }},
            {"AttributeLayerMap", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "AttributeLayerMap"}
                }},
                {"properties", {
                    {"Guidance", {{"$ref", "#/$defs/GuidanceLayer"}}}
                }}
            }},
            {"GuidanceLayer", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "AttributeContainer"}
                }},
                {"properties", {
                    {"SPEED_LIMIT", {
                        {"anyOf", nlohmann::json::array({
                            {
                                {"type", "object"},
                                {"x-mapget", {
                                    {"metaType", "Attribute"},
                                    {"attributeTypeCode", "SPEED_LIMIT"},
                                    {"rdsValueField", "speedLimit"}
                                }},
                                {"properties", {
                                    {"speedLimit", {
                                        {"type", "integer"},
                                        {"minimum", 0},
                                        {"maximum", 255}
                                    }},
                                    {"value", {
                                        {"anyOf", nlohmann::json::array({
                                            {{"type", "null"}},
                                            {{"type", "integer"}},
                                            {{"type", "string"}}
                                        })}
                                    }}
                                }}
                            },
                            {
                                {"type", "array"},
                                {"items", {
                                    {"type", "object"},
                                    {"x-mapget", {
                                        {"metaType", "Attribute"},
                                        {"attributeTypeCode", "SPEED_LIMIT"},
                                        {"rdsValueField", "speedLimit"}
                                    }},
                                    {"properties", {
                                        {"speedLimit", {
                                            {"type", "integer"},
                                            {"minimum", 0},
                                            {"maximum", 255}
                                        }}
                                    }}
                                }}
                            }
                        })},
                        {"x-mapget", {
                            {"metaType", "Attribute"},
                            {"attributeTypeCode", "SPEED_LIMIT"},
                            {"rdsValueField", "speedLimit"}
                        }},
                        {"x-mapget-multimap", true}
                    }}
                }}
            }}
        }}
    };

    return {
        {"layerId", "NDS.Classic-Routing"},
        {"type", "Features"},
        {"featureTypes", nlohmann::json::array({
            {
                {"name", "Link"},
                {"uniqueIdCompositions", nlohmann::json::array({
                    nlohmann::json::array({{{"partId", "linkId"}, {"datatype", "U32"}}})
                })}
            }
        })},
        {"featureModelSchema", std::move(schema)}
    };
}

/** Build a schema-backed layer where one enum value is shared by base and prefixed warning attributes. */
nlohmann::json warningSignLayerInfoJson()
{
    auto schema = nlohmann::json{
        {"$schema", "http://json-schema.org/draft-07/schema#"},
        {"oneOf", nlohmann::json::array({{{"$ref", "#/$defs/Feature"}}})},
        {"$defs", {
            {"Feature", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "Feature"},
                    {"featureType", "Road"}
                }},
                {"properties", {
                    {"typeId", {{"const", "Road"}}},
                    {"properties", {{"$ref", "#/$defs/FeatureProperties"}}}
                }}
            }},
            {"FeatureProperties", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "FeatureProperties"},
                    {"featureType", "Road"}
                }},
                {"properties", {
                    {"layer", {{"$ref", "#/$defs/AttributeLayerMap"}}}
                }}
            }},
            {"AttributeLayerMap", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "AttributeLayerMap"},
                    {"featureType", "Road"}
                }},
                {"properties", {
                    {"RoadRulesLayer", {{"$ref", "#/$defs/RulesLayer"}}}
                }}
            }},
            {"RulesLayer", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "AttributeContainer"}
                }},
                {"properties", {
                    {"WARNING_SIGN", {{"$ref", "#/$defs/WarningSignAttribute"}}},
                    {"MOVABLE_WARNING_SIGN", {{"$ref", "#/$defs/MovableWarningSignAttribute"}}}
                }}
            }},
            {"WarningSignAttribute", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "Attribute"},
                    {"attributeTypeCode", "WARNING_SIGN"},
                    {"attributeType", "synthetic.RulesAttributeType"}
                }},
                {"properties", {
                    {"attributeValue", {{"$ref", "#/$defs/WarningSignValue"}}}
                }}
            }},
            {"MovableWarningSignAttribute", {
                {"type", "object"},
                {"x-mapget", {
                    {"metaType", "Attribute"},
                    {"attributeTypeCode", "MOVABLE_WARNING_SIGN"},
                    {"attributeType", "synthetic.RulesAttributeType"}
                }},
                {"properties", {
                    {"attributeValue", {{"$ref", "#/$defs/MovableWarningSignValue"}}}
                }}
            }},
            {"WarningSignValue", {
                {"type", "object"},
                {"properties", {
                    {"warningSign", {{"$ref", "#/$defs/WarningSignEnum"}}}
                }}
            }},
            {"MovableWarningSignValue", {
                {"type", "object"},
                {"properties", {
                    {"movableWarningSign", {{"$ref", "#/$defs/WarningSignEnum"}}}
                }}
            }},
            {"WarningSignEnum", {
                {"type", "string"},
                {"enum", nlohmann::json::array({"SPEED_LIMIT_END"})},
                {"x-mapget", {
                    {"zserioType", "nds.signs.warning.WarningSign"}
                }}
            }}
        }}
    };

    return {
        {"layerId", "Road"},
        {"type", "Features"},
        {"featureTypes", nlohmann::json::array({
            {
                {"name", "Road"},
                {"uniqueIdCompositions", nlohmann::json::array({
                    nlohmann::json::array({{{"partId", "id"}, {"datatype", "U32"}}})
                })}
            }
        })},
        {"featureModelSchema", std::move(schema)}
    };
}

std::shared_ptr<mapget::TileFeatureLayer> makeLineTestTile(mapget::TileId tileId)
{
    auto layer = std::make_shared<mapget::TileFeatureLayer>(
        tileId,
        "LineTestNode",
        "LineTestMap",
        lineTestLayerInfo(),
        std::make_shared<simfil::StringPool>());

    auto const center = mapget::Point(tileId.centerWgs84());
    auto feature = layer->newFeature("Way", {{"wayId", 1}});
    feature->addLine({
        {center.x - 0.0005, center.y, 0.0},
        {center.x + 0.0005, center.y, 0.0},
    });
    return layer;
}

/** Build a minimal feature layer used to exercise detached feature references in inspection output. */
std::shared_ptr<mapget::LayerInfo> externalReferenceInspectionLayerInfo()
{
    return mapget::LayerInfo::fromJson(nlohmann::json::parse(R"json(
    {
        "layerId": "InspectionReferenceLayer",
        "type": "Features",
        "featureTypes": [
            {
                "name": "Way",
                "uniqueIdCompositions": [[
                    {"partId": "wayId", "datatype": "U32"}
                ]]
            }
        ]
    })json"));
}

/** Create one feature whose relation and validity both point to a detached external-map feature id. */
std::shared_ptr<mapget::TileFeatureLayer> makeExternalReferenceInspectionTile(mapget::TileId tileId)
{
    // Structured mapget fields use its static dictionary entries (id, mapId,
    // typeId). Match the production parser's pool instead of a bare Simfil pool.
    auto layer = std::make_shared<mapget::TileFeatureLayer>(
        tileId,
        "InspectionReferenceNode",
        "InspectionReferenceMap",
        externalReferenceInspectionLayerInfo(),
        std::make_shared<mapget::StringPool>("InspectionReferenceNode"));

    auto const center = mapget::Point(tileId.centerWgs84());
    auto source = layer->newFeature("Way", {{"wayId", 1}});
    source->addLine({
        {center.x - 0.0005, center.y, 0.0},
        {center.x + 0.0005, center.y, 0.0},
    });

    source->addRelation(
        "linkedWay",
        layer->newFeatureId("UnregisteredTarget", {{"externalPart", INT64_MAX}, {"label", "007"}}, "ValidationMap"));

    auto attr = source->attributeLayers()->newLayer("limits")->newAttribute("speed");
    attr->validity()->newFeatureId(
        layer->newFeatureId("Way", {{"wayId", 3}}, "ValidationMap"),
        mapget::Validity::Positive);

    return layer;
}

/** Creates a single source-data reference collection for inspection provenance tests. */
mapget::model_ptr<mapget::SourceDataReferenceCollection> makeInspectionSourceDataRefs(
    mapget::TileFeatureLayer& tile,
    std::string const& layerId,
    size_t bitOffset)
{
    auto const layerIdString = tile.strings()->emplace(layerId).value();
    auto const qualifierString = tile.strings()->emplace("Value").value();
    mapget::QualifiedSourceDataReference ref{
        .address_ = mapget::SourceDataAddress::fromBitPosition(bitOffset, 8),
        .layerId_ = layerIdString,
        .qualifier_ = qualifierString,
    };
    return tile.newSourceDataReferenceCollection({&ref, 1});
}

/** Recursively collect rendered FeatureId rows from the inspection tree for focused assertions. */
void collectFeatureReferenceRows(
    nlohmann::json const& node,
    std::vector<nlohmann::json>& featureRefs)
{
    if (node.is_array()) {
        for (auto const& child : node) {
            collectFeatureReferenceRows(child, featureRefs);
        }
        return;
    }

    if (!node.is_object()) {
        return;
    }

    if (node.value("type", 0U) == static_cast<uint32_t>(InspectionConverter::ValueType::FeatureId)) {
        featureRefs.push_back(node);
    }

    if (node.contains("children")) {
        collectFeatureReferenceRows(node.at("children"), featureRefs);
    }
}

/** Recursively collect inspection hover ids so URL-facing row identities can be asserted. */
void collectInspectionHoverIds(
    nlohmann::json const& node,
    std::vector<std::string>& hoverIds)
{
    if (node.is_array()) {
        for (auto const& child : node) {
            collectInspectionHoverIds(child, hoverIds);
        }
        return;
    }

    if (!node.is_object()) {
        return;
    }

    if (node.contains("hoverId")) {
        hoverIds.push_back(node.value("hoverId", std::string{}));
    }

    if (node.contains("children")) {
        collectInspectionHoverIds(node.at("children"), hoverIds);
    }
}

nlohmann::json const* findInspectionNode(
    nlohmann::json const& node,
    std::function<bool(nlohmann::json const&)> const& predicate)
{
    if (node.is_array()) {
        for (auto const& child : node) {
            if (auto const* result = findInspectionNode(child, predicate)) {
                return result;
            }
        }
        return nullptr;
    }

    if (!node.is_object()) {
        return nullptr;
    }

    if (predicate(node)) {
        return &node;
    }

    if (node.contains("children")) {
        return findInspectionNode(node.at("children"), predicate);
    }
    return nullptr;
}

nlohmann::json const* findInspectionNodeByKey(nlohmann::json const& node, std::string const& key)
{
    return findInspectionNode(node, [&key](nlohmann::json const& candidate) {
        return candidate.value("key", nlohmann::json{}) == key;
    });
}

/** Find a direct inspection child by key without searching grandchildren. */
nlohmann::json const* findInspectionDirectChildByKey(nlohmann::json const& node, std::string const& key)
{
    if (!node.contains("children") || !node.at("children").is_array()) {
        return nullptr;
    }
    for (auto const& child : node.at("children")) {
        if (child.value("key", nlohmann::json{}) == key) {
            return &child;
        }
    }
    return nullptr;
}

/** Collect the labels from value bubbles attached directly to one inspection node. */
std::vector<std::string> inspectionValueBubbleLabels(nlohmann::json const& node)
{
    std::vector<std::string> labels;
    if (!node.contains("valueBubbles") || !node.at("valueBubbles").is_array()) {
        return labels;
    }
    for (auto const& bubble : node.at("valueBubbles")) {
        labels.push_back(bubble.value("label", std::string{}));
    }
    return labels;
}

/** Collect the labels from key-column metadata bubbles attached to one inspection node. */
std::vector<std::string> inspectionKeyBubbleLabels(nlohmann::json const& node)
{
    std::vector<std::string> labels;
    if (!node.contains("keyBubbles") || !node.at("keyBubbles").is_array()) {
        return labels;
    }
    for (auto const& bubble : node.at("keyBubbles")) {
        labels.push_back(bubble.value("label", std::string{}));
    }
    return labels;
}

nlohmann::json const* findInspectionNodeByGeoJsonPath(nlohmann::json const& node, std::string const& path)
{
    return findInspectionNode(node, [&path](nlohmann::json const& candidate) {
        return candidate.value("geoJsonPath", std::string{}) == path;
    });
}

void collectInspectionGeoJsonPaths(nlohmann::json const& node, std::vector<std::string>& paths)
{
    if (node.is_array()) {
        for (auto const& child : node) {
            collectInspectionGeoJsonPaths(child, paths);
        }
        return;
    }

    if (!node.is_object()) {
        return;
    }

    if (node.contains("geoJsonPath")) {
        paths.push_back(node.value("geoJsonPath", std::string{}));
    }

    if (node.contains("children")) {
        collectInspectionGeoJsonPaths(node.at("children"), paths);
    }
}

bool reportHasProperty(nlohmann::json const& report, std::string const& property)
{
    if (!report.contains("issues") || !report["issues"].is_array()) {
        return false;
    }
    for (auto const& issue : report["issues"]) {
        if (issue.value("property", std::string()) == property) {
            return true;
        }
    }
    return false;
}

BoundEvalFun booleanEvalFun(std::map<std::string, bool> values)
{
    return BoundEvalFun{
        [values = std::move(values)](std::string const& expression) {
            auto key = expression;
            if (key.starts_with("any(") && key.ends_with(")")) {
                key = key.substr(4, key.size() - 5);
            }
            auto found = values.find(key);
            return simfil::Value(found != values.end() && found->second);
        },
        {}
    };
}
}

TEST_CASE("FeatureInspection", "[erdblick.inspection]")
{
    TileLayerParser tlp;
    auto testLayer = TestDataProvider(tlp).getTestLayer(42., 11., 13);
    for (auto const& f : *testLayer) {
        auto inspection = InspectionConverter().convert(f);
        REQUIRE(inspection.size() > 0);
        REQUIRE(inspection.at(0)["key"].as<std::string>() == "Identifiers");

        auto const* typeNode = findInspectionDirectChildByKey((*inspection).at(0), "type");
        REQUIRE(typeNode);
        REQUIRE(typeNode->value("geoJsonPath", std::string{}) == "typeId");

        auto const* featureIdNode = findInspectionDirectChildByKey((*inspection).at(0), "featureId");
        REQUIRE(featureIdNode);
        REQUIRE_FALSE(featureIdNode->contains("children"));
        REQUIRE(featureIdNode->value("value", std::string{}) == f->id()->toString());
        REQUIRE(featureIdNode->value("type", 0U) == static_cast<uint32_t>(InspectionConverter::ValueType::FeatureId));
        REQUIRE(featureIdNode->value("mapId", std::string{}) == f->model().mapId());
        REQUIRE(featureIdNode->value("geoJsonPath", std::string{}) == "id");

        for (auto const& [key, value] : f->id()->keyValuePairs()) {
            auto const* idPartNode = findInspectionDirectChildByKey((*inspection).at(0), std::string(key));
            REQUIRE(idPartNode);
            REQUIRE_FALSE(idPartNode->contains("children"));
            REQUIRE(idPartNode->value("geoJsonPath", std::string{}) == key);
            if (std::holds_alternative<int64_t>(value)) {
                REQUIRE(idPartNode->at("value").get<int64_t>() == std::get<int64_t>(value));
            } else {
                REQUIRE(idPartNode->value("value", std::string{}) == std::get<std::string_view>(value));
            }
        }

        bool hasFeatureRoot = false;
        for (uint32_t i = 0; i < inspection.size(); ++i) {
            if (inspection.at(i)["key"].as<std::string>() == "Feature") {
                hasFeatureRoot = true;
                break;
            }
        }
        REQUIRE_FALSE(hasFeatureRoot);
    }
}

TEST_CASE("FeatureInspection preserves unsigned 64-bit identifier rows", "[erdblick.inspection]")
{
    constexpr auto objectId = uint64_t{9007199254740993ULL};
    constexpr auto maximumObjectId = std::numeric_limits<uint64_t>::max();
    auto layer = std::make_shared<mapget::TileFeatureLayer>(
        mapget::PartitionId::object(objectId),
        "InspectionObjectNode",
        "InspectionObjectMap",
        objectInspectionLayerInfo(),
        std::make_shared<simfil::StringPool>());

    for (auto const id : {objectId, maximumObjectId}) {
        auto feature = layer->newFeature("Road", {
            {"tileId", std::bit_cast<int64_t>(id)},
            {"roadId", int64_t{1}},
        });
        auto inspection = InspectionConverter().convert(feature);
        auto const* identifiers = findInspectionNodeByKey(*inspection, "Identifiers");
        REQUIRE(identifiers);
        auto const* objectIdNode = findInspectionDirectChildByKey(*identifiers, "tileId");
        REQUIRE(objectIdNode);
        REQUIRE(objectIdNode->value("value", std::string{}) == std::to_string(id));
    }
}

TEST_CASE("Mesh selection supplements the canonical feature ID with its GLB node index", "[erdblick.inspection]")
{
    auto tile = makeExternalReferenceInspectionTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);
    tile->setGlbAttachmentName("scene.glb");
    feature->attributes()->addField("gltfNodeIndex", tile->newValue(int64_t{0}));
    auto subtree = InspectionConverter().convert(feature);
    auto identifiers = findInspectionNodeByKey(*subtree, "Identifiers");
    REQUIRE(identifiers);
    CHECK_FALSE(findInspectionDirectChildByKey(*identifiers, "gltfNodeIndex"));

    tile->setInfo("GLTF/nodeSelection", "mesh");
    auto mesh = InspectionConverter().convert(feature);
    identifiers = findInspectionNodeByKey(*mesh, "Identifiers");
    REQUIRE(identifiers);
    REQUIRE(findInspectionDirectChildByKey(*identifiers, "wayId"));
    const auto node = findInspectionDirectChildByKey(*identifiers, "gltfNodeIndex");
    REQUIRE(node);
    CHECK(node->at("value") == 0);
    CHECK(node->at("geoJsonPath") == "attributes.gltfNodeIndex");
}

TEST_CASE("FeatureInspection preserves external feature-reference map ids", "[erdblick.inspection]")
{
    auto tile = makeExternalReferenceInspectionTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto inspection = InspectionConverter().convert(feature);
    std::vector<nlohmann::json> featureRefs;
    collectFeatureReferenceRows(*inspection, featureRefs);
    for (auto const& expected : {
        nlohmann::json{{"mapId", "ValidationMap"}, {"typeId", "UnregisteredTarget"},
            {"id", {{"externalPart", INT64_MAX}, {"label", "007"}}}},
        nlohmann::json{{"mapId", "ValidationMap"}, {"typeId", "Way"}, {"id", {{"wayId", 3}}}}}) {
        auto row = std::ranges::find_if(featureRefs, [&](auto const& value) {
            return value.contains("featureReference") && value.at("featureReference") == expected;
        });
        REQUIRE(row != featureRefs.end());
        CHECK(row->at("mapId") == "ValidationMap");
        // Display JSON is descriptive only; navigation consumes the typed
        // reference, preserving named integer/string parts without a schema.
        CHECK(nlohmann::json::parse(row->at("value").get<std::string>()) == expected);
    }
}

TEST_CASE("Undeclared pointValidities remains an ordinary producer field in inspection", "[erdblick.inspection][shapepoint]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    auto attr = feature->attributeLayers()->newLayer("Survey")->newAttribute("counts");
    auto counts = tile->newArray();
    counts->append(int64_t{7});
    REQUIRE(attr->addField("pointValidities", counts));
    const auto tree = InspectionConverter().convert(feature);
    const auto* row = findInspectionNodeByKey(*tree, "counts");
    REQUIRE(row);
    const auto& children = row->at("children");
    REQUIRE(std::ranges::count_if(children, [](auto const& child) { return child.at("key") == "pointValidities"; }) == 1);
    const auto* field = findInspectionNodeByKey(*row, "pointValidities");
    REQUIRE(field);
    CHECK(field->at("children").at(0).at("value") == 7);
}

TEST_CASE("FeatureInspection exposes traversal-based attribute hover ids", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto firstLayer = feature->attributeLayers()->newLayer("first-layer");
    auto first = firstLayer->newAttribute("first");
    first->addField("value", tile->newValue(int64_t(1)));
    auto secondLayer = feature->attributeLayers()->newLayer("second-layer");
    auto second = secondLayer->newAttribute("second");
    second->addField("value", tile->newValue(int64_t(2)));
    second->validity()->newFeatureId(
        tile->newFeatureId("Way", {{"wayId", 1}}),
        mapget::Validity::Positive);

    auto inspection = InspectionConverter().convert(feature);
    std::vector<std::string> hoverIds;
    collectInspectionHoverIds(*inspection, hoverIds);

    REQUIRE(
        std::find(
            hoverIds.begin(),
            hoverIds.end(),
            "Way.1:attribute#0") != hoverIds.end());
    REQUIRE(
        std::find(
            hoverIds.begin(),
            hoverIds.end(),
            "Way.1:attribute#1") != hoverIds.end());
    REQUIRE(
        std::find(
            hoverIds.begin(),
            hoverIds.end(),
            "Way.1:attribute#1:validity#0") != hoverIds.end());
}

TEST_CASE(
    "Property references preserve stored validity slots, coordinates and provenance",
    "[erdblick.inspection][validity-reference]")
{
    auto tile = makeExternalReferenceInspectionTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    auto attr = feature->attributeLayers()->newLayer("survey")->newAttribute("stations");
    attr->validity()->newDirection(mapget::Validity::Positive);
    auto observations = tile->newArray();
    auto position = tile->newGeometry(mapget::GeomType::Points);
    position->append({42.015625, 11.03125, 17.});
    position->setSourceDataReferences(makeInspectionSourceDataRefs(*tile, "survey-bits", 48));
    for (uint32_t index : {1u, 2u}) {
        attr->validity()->newGeometry(position)->setTag("survey-position");
        auto row = tile->newObject();
        REQUIRE(row->addField("rawReading", int64_t(100 + index)));
        REQUIRE(row->addField("station", tile->newValidityReference(attr, index)));
        observations->append(row);
    }
    // The same enumerable JSON shape in an ordinary object is not a reference.
    auto lookalike = tile->newObject();
    REQUIRE(lookalike->addField("$mapgetValidity", int64_t(1)));
    observations->append(lookalike);
    REQUIRE(attr->addField("observations", observations));

    auto tree = InspectionConverter().convert(feature);
    auto const* list = findInspectionNodeByKey(*tree, "observations");
    REQUIRE(list);
    auto const& rows = list->at("children");
    REQUIRE(rows.size() == 3);
    for (uint32_t index : {1u, 2u}) {
        auto const& row = rows.at(index - 1);
        auto const* raw = findInspectionNodeByKey(row, "rawReading");
        REQUIRE(raw);
        CHECK(raw->at("value") == 100 + index);
        auto const* ref = findInspectionNodeByKey(row, "station");
        REQUIRE(ref);
        CHECK(ref->at("referenceHoverId") == "Way.1:attribute#1:validity#" + std::to_string(index));
        auto const* ordinal = findInspectionNodeByKey(*ref, "$mapgetValidity");
        REQUIRE(ordinal);
        CHECK(ordinal->at("value") == index);
        CHECK(
            ref->at("sourceDataReferences")
                .at(0)
                .at("mapTileKey")
                .get<std::string>()
                .find("survey-bits") != std::string::npos);
        auto const stored = position->pointAt(0);
        CHECK(ref->at("value") == nlohmann::json::array({stored.x, stored.y, stored.z}));
        CHECK_FALSE(ref->contains("pointIndex"));
        CHECK_FALSE(ref->contains("valueBubbles"));
    }
    CHECK_FALSE(rows.at(2).contains("referenceHoverId"));
}

TEST_CASE("FeatureInspection copies canonical array search paths", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto testObject = tile->newObject();
    auto items = tile->newArray();
    items->append(tile->newValue("A"));
    items->append(tile->newValue("B"));
    REQUIRE(testObject->addField("items", items).has_value());

    auto emptyItems = tile->newArray();
    REQUIRE(testObject->addField("emptyItems", emptyItems).has_value());

    auto objectItems = tile->newArray();
    auto objectItem = tile->newObject();
    REQUIRE(objectItem->addField("code", "C").has_value());
    objectItems->append(objectItem);
    REQUIRE(testObject->addField("objectItems", objectItems).has_value());

    REQUIRE(feature->attributes()->addField("test", testObject).has_value());

    auto inspection = InspectionConverter().convert(feature);
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "attributes.test.items.*"));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "attributes.test.items[0]"));
    auto const* emptyItemsNode = findInspectionNodeByGeoJsonPath(*inspection, "attributes.test.emptyItems.*");
    REQUIRE(emptyItemsNode);
    REQUIRE(emptyItemsNode->at("value").is_null());
    REQUIRE(emptyItemsNode->value("valueCount", std::string{}) == "0");
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "attributes.test.objectItems.*"));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "attributes.test.objectItems[0].code"));

    std::vector<std::string> paths;
    collectInspectionGeoJsonPaths(*inspection, paths);
    REQUIRE(std::ranges::none_of(paths, [](std::string const& path) {
        return path.find(".[\"0\"]") != std::string::npos;
    }));
}

TEST_CASE("FeatureInspection bounds point previews across clusters without truncating exports", "[erdblick.inspection]")
{
    auto tile = std::make_shared<mapget::TileFeatureLayer>(
        mapget::TileId::fromWgs84(42., 11., 13), "PointPreviewNode", "PointPreviewMap",
        lineTestLayerInfo(), std::make_shared<mapget::StringPool>("PointPreviewNode"));
    auto feature = tile->newFeature("Way", {{"wayId", 1}});
    feature->addLine({{42., 11., 0.}, {42.0001, 11., 0.}});
    for (int cluster = 0; cluster < 3; ++cluster) {
        auto geometry = tile->newGeometry(mapget::GeomType::Points, 200, true);
        for (int i = 0; i < 200; ++i)
            geometry->append({42.0 + i * 1e-6, 11.0, double(cluster)});
        feature->addGeometry(geometry);
    }
    auto const exported = feature->geom()->toJson();
    auto inspection = InspectionConverter().convert(feature);
    // The existing line keeps its full preview; only point coordinates share the 256 budget.
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[0].coordinates[1]"));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[1].coordinates[199]"));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[2].coordinates[55]"));
    REQUIRE_FALSE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[2].coordinates[56]"));
    REQUIRE_FALSE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[3].coordinates[0]"));
    REQUIRE((*inspection).dump().find("Showing 0 of 200 coordinates") != std::string::npos);
    REQUIRE(tile->sourceId().empty());
    const auto picked = InspectionConverter().convertAtShapePoint(feature, 3, 150, "");
    auto vertex = findInspectionNodeByGeoJsonPath(*picked, "geometry.geometries[3].coordinates[150]");
    REQUIRE(vertex);
    REQUIRE(vertex->at("geometryOrdinal") == 3);
    REQUIRE(vertex->at("pointIndex") == 150);
    CHECK_FALSE(vertex->contains("valueCount"));
    REQUIRE(vertex->at("valueBubbles").size() == 3);
    const std::array axes = {"longitude", "latitude", "height"};
    for (size_t i = 0; i < axes.size(); ++i) {
        const auto* axis = findInspectionNodeByKey(*vertex, axes[i]);
        REQUIRE(axis);
        CHECK(axis->at("value") == vertex->at("value")[i]);
        CHECK(vertex->at("valueBubbles")[i].at("targetNodeId") == axis->at("nodeId"));
    }
    REQUIRE_FALSE(findInspectionNodeByGeoJsonPath(*picked, "geometry.geometries[3].coordinates[149]"));
    REQUIRE(feature->geom()->toJson() == exported);
    REQUIRE(exported.at("geometries").at(3).at("coordinates").size() == 200);
}

TEST_CASE("Shape-point inspection and focus use the current provider's feature and vertex bounds",
          "[erdblick.inspection][shapepoint]")
{
    auto load = [](std::vector<mapget::Point> const& points) {
        auto tile = std::make_shared<mapget::TileFeatureLayer>(
            mapget::TileId::fromWgs84(42., 11., 13), "point-pool", "Map", lineTestLayerInfo(),
            std::make_shared<mapget::StringPool>("point-pool"));
        tile->setSourceId("survey");
        tile->newFeature("Way", {{"wayId", 1}})->addLine(points);
        return tile;
    };
    const auto previous = load({{42, 11, 0}, {42, 11, 10}, {42, 11, 20}});
    const auto current = load({{42, 11, 0}, {42, 11, 35}});
    const auto oldFeature = previous->find("Way.1");
    const auto feature = current->find("Way.1");
    REQUIRE(oldFeature);
    REQUIRE(feature);
    CHECK(*InspectionConverter::geometryVertexPositions(feature, 0) == nlohmann::json::array({42, 11, 0, 42, 11, 35}));
    CHECK((*InspectionConverter::geometryVertexPositions(feature, 1)).empty());
    CHECK((*InspectionConverter::shapePointPosition(oldFeature, 0, 1, "survey")).at("z") == 10);
    CHECK((*InspectionConverter::shapePointPosition(feature, 0, 1, "survey")).at("z") == 35);
    auto selected = InspectionConverter().convertAtShapePoint(feature, 0, 1, "survey");
    CHECK(findInspectionNodeByGeoJsonPath(*selected, "geometry.coordinates[1][2]"));

    auto unavailable = [](auto const& selectedFeature, uint32_t geometry, uint32_t index, std::string const& source) {
        CAPTURE(geometry, index, source);
        auto tree = InspectionConverter().convertAtShapePoint(selectedFeature, geometry, index, source);
        auto row = findInspectionNodeByKey(*tree, "Shape point unavailable");
        REQUIRE(row);
        CHECK(row->at("reopenFeature") == true);
        CHECK_FALSE(findInspectionNodeByKey(*tree, "Geometry"));
        CHECK((*InspectionConverter::shapePointPosition(selectedFeature, geometry, index, source)).is_null());
    };
    unavailable(feature, 0, 2, "survey"); // This vertex existed in the previous feature.
    unavailable(feature, 1, 0, "survey");
    unavailable(feature, 0, 1, "another-provider");
    unavailable(feature, 0, 1, ""); // An unspecified provider is not a wildcard.
    unavailable(current->find("Way.2"), 0, 1, "survey");
}

TEST_CASE("FeatureInspection copies geometry search paths", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto inspection = InspectionConverter().convert(feature);

    auto const* geometryType = findInspectionNodeByGeoJsonPath(*inspection, "geometry.type");
    REQUIRE(geometryType);
    REQUIRE(geometryType->value("value", std::string{}) == "Polyline");
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.coordinates[0]"));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.coordinates[1]"));
    REQUIRE_FALSE(findInspectionNodeByGeoJsonPath(*inspection, "geometry[0]"));
    REQUIRE_FALSE(findInspectionNodeByGeoJsonPath(*inspection, "geometry[0][0]"));
}

TEST_CASE("FeatureInspection copies geometry collection search paths", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto const center = mapget::Point(tile->tileId().centerWgs84());
    feature->addPoint({center.x, center.y + 0.0005, 0.0});

    auto inspection = InspectionConverter().convert(feature);

    auto const* firstGeometryType = findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[0].type");
    REQUIRE(firstGeometryType);
    REQUIRE(firstGeometryType->value("value", std::string{}) == "Polyline");
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[0].coordinates[0]"));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[0].coordinates[1]"));

    auto const* secondGeometryType = findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[1].type");
    REQUIRE(secondGeometryType);
    REQUIRE(secondGeometryType->value("value", std::string{}) == "Points");
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, "geometry.geometries[1].coordinates[0]"));
    REQUIRE_FALSE(findInspectionNodeByGeoJsonPath(*inspection, "geometry[1]"));
}

TEST_CASE("FeatureInspection keeps scalar value paths on leaf nodes", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("SPEED_LIMIT_METRIC");
    auto attrValue = tile->newObject();
    REQUIRE(attrValue->addField("speedLimitKmh", int64_t(50)).has_value());
    REQUIRE(attr->addField("attributeValue", attrValue).has_value());

    auto inspection = InspectionConverter().convert(feature);
    auto const* attrNode = findInspectionNodeByKey(*inspection, "SPEED_LIMIT_METRIC");
    REQUIRE(attrNode);
    REQUIRE(attrNode->at("value").is_null());
    REQUIRE(
        attrNode->value("geoJsonPath", std::string{}) ==
        "attributes.layer.rules.SPEED_LIMIT_METRIC");

    auto const* speedLimitNode = findInspectionNodeByGeoJsonPath(
        *inspection,
        "attributes.layer.rules.SPEED_LIMIT_METRIC.attributeValue.speedLimitKmh");
    REQUIRE(speedLimitNode);
    REQUIRE(speedLimitNode->value("value", 0) == 50);
}

TEST_CASE("FeatureInspection exposes propagated scalar value bubbles", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("ROAD_LOCATION_ID");
    auto roadLocation = tile->newObject();
    REQUIRE(roadLocation->addField("locationId", int64_t(418182439)).has_value());
    REQUIRE(roadLocation->addField("locationIndex", int64_t(0)).has_value());

    auto attrValue = tile->newObject();
    REQUIRE(attrValue->addField("numLocations", int64_t(1)).has_value());
    REQUIRE(attrValue->addField("roadLocationId", roadLocation).has_value());
    REQUIRE(attrValue->addBool("sameDirectionAsSource", true).has_value());
    REQUIRE(attrValue->addBool("completeLocation", true).has_value());
    REQUIRE(attrValue->addBool("optionalFlag", false).has_value());
    REQUIRE(attr->addField("attributeValue", attrValue).has_value());

    auto inspection = InspectionConverter().convert(feature);
    auto const* attrNode = findInspectionNodeByKey(*inspection, "ROAD_LOCATION_ID");
    REQUIRE(attrNode);
    auto labels = inspectionValueBubbleLabels(*attrNode);
    REQUIRE(std::find(labels.begin(), labels.end(), "418182439 0") != labels.end());
    REQUIRE(std::find(labels.begin(), labels.end(), "sameDirectionAsSource") != labels.end());
    REQUIRE(std::find(labels.begin(), labels.end(), "completeLocation") != labels.end());
    REQUIRE(std::find(labels.begin(), labels.end(), "numLocations") == labels.end());
    REQUIRE(std::find(labels.begin(), labels.end(), "optionalFlag") == labels.end());

    auto const* completeLocationNode = findInspectionNodeByGeoJsonPath(
        *inspection,
        "attributes.layer.rules.ROAD_LOCATION_ID.attributeValue.completeLocation");
    REQUIRE(completeLocationNode);
    auto leafLabels = inspectionValueBubbleLabels(*completeLocationNode);
    REQUIRE(std::find(leafLabels.begin(), leafLabels.end(), "true") != leafLabels.end());

    auto const* rulesLayer = findInspectionNodeByKey(*inspection, "rules");
    REQUIRE(rulesLayer);
    REQUIRE_FALSE(rulesLayer->contains("valueBubbles"));

    auto const* identifiersNode = findInspectionNodeByKey(*inspection, "Identifiers");
    REQUIRE(identifiersNode);
    REQUIRE_FALSE(identifiersNode->contains("valueBubbles"));
    auto const* featureIdNode = findInspectionDirectChildByKey(*identifiersNode, "featureId");
    REQUIRE(featureIdNode);
    REQUIRE_FALSE(featureIdNode->contains("valueBubbles"));
}

TEST_CASE("FeatureInspection exposes attribute layer ids as key bubbles", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto firstLayer = feature->attributeLayers()->newLayer("rules");
    firstLayer->setId(7);
    firstLayer->newAttribute("SPEED_LIMIT_METRIC");

    auto secondLayer = feature->attributeLayers()->newLayer("rules");
    secondLayer->setId(8);
    secondLayer->newAttribute("ROAD_LOCATION_ID");

    auto inspection = InspectionConverter().convert(feature);
    auto const* attributeLayersNode = findInspectionNodeByKey(*inspection, "Attribute Layers");
    REQUIRE(attributeLayersNode);
    REQUIRE(attributeLayersNode->contains("children"));

    std::vector<std::string> idLabels;
    for (auto const& child : attributeLayersNode->at("children")) {
        if (child.value("key", std::string{}) != "rules") {
            continue;
        }
        auto labels = inspectionKeyBubbleLabels(child);
        REQUIRE(labels.size() == 1);
        idLabels.push_back(labels.front());
    }

    REQUIRE(idLabels == std::vector<std::string>{"#7", "#8"});
}

TEST_CASE("FeatureInspection summarizes boolean arrays as named bit vectors", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("BOOLEAN_FLAGS");
    auto flags = tile->newArray();
    flags->append(tile->newSmallValue(false));
    flags->append(tile->newSmallValue(false));
    flags->append(tile->newSmallValue(true));
    flags->append(tile->newSmallValue(false));

    auto attrValue = tile->newObject();
    REQUIRE(attrValue->addField("myBool", flags).has_value());
    REQUIRE(attr->addField("attributeValue", attrValue).has_value());

    auto inspection = InspectionConverter().convert(feature);
    auto const* flagsNode = findInspectionNodeByGeoJsonPath(
        *inspection,
        "attributes.layer.rules.BOOLEAN_FLAGS.attributeValue.myBool.*");
    REQUIRE(flagsNode);
    auto flagsLabels = inspectionValueBubbleLabels(*flagsNode);
    REQUIRE(std::find(flagsLabels.begin(), flagsLabels.end(), "0 0 1 0") != flagsLabels.end());

    auto const* attrNode = findInspectionNodeByKey(*inspection, "BOOLEAN_FLAGS");
    REQUIRE(attrNode);
    auto attrLabels = inspectionValueBubbleLabels(*attrNode);
    REQUIRE(std::find(attrLabels.begin(), attrLabels.end(), "myBool 0 0 1 0") != attrLabels.end());
}

TEST_CASE("FeatureInspection summarizes days of week as compact value bubbles", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("ACTIVE_DAYS");
    auto daysOfWeek = tile->newObject();
    REQUIRE(daysOfWeek->addBool("isMonday", true).has_value());
    REQUIRE(daysOfWeek->addBool("isTuesday", true).has_value());
    REQUIRE(daysOfWeek->addBool("isWednesday", true).has_value());
    REQUIRE(daysOfWeek->addBool("isThursday", false).has_value());
    REQUIRE(daysOfWeek->addBool("isFriday", false).has_value());
    REQUIRE(daysOfWeek->addBool("isSaturday", true).has_value());
    REQUIRE(daysOfWeek->addBool("isSunday", false).has_value());
    REQUIRE(daysOfWeek->addBool("isInclusive", true).has_value());

    auto attrValue = tile->newObject();
    REQUIRE(attrValue->addField("daysOfWeek", daysOfWeek).has_value());
    REQUIRE(attr->addField("attributeValue", attrValue).has_value());

    auto inspection = InspectionConverter().convert(feature);
    auto const* daysNode = findInspectionNodeByGeoJsonPath(
        *inspection,
        "attributes.layer.rules.ACTIVE_DAYS.attributeValue.daysOfWeek");
    REQUIRE(daysNode);
    auto labels = inspectionValueBubbleLabels(*daysNode);
    REQUIRE(std::find(labels.begin(), labels.end(), "Mon-Wed,Sat") != labels.end());
    REQUIRE(std::find(labels.begin(), labels.end(), "isInclusive") != labels.end());
}

TEST_CASE("FeatureInspection summarizes months of year as compact value bubbles", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("ACTIVE_MONTHS");
    auto monthsOfYear = tile->newObject();
    REQUIRE(monthsOfYear->addBool("january", true).has_value());
    REQUIRE(monthsOfYear->addBool("february", true).has_value());
    REQUIRE(monthsOfYear->addBool("march", false).has_value());
    REQUIRE(monthsOfYear->addBool("april", false).has_value());
    REQUIRE(monthsOfYear->addBool("may", true).has_value());
    REQUIRE(monthsOfYear->addBool("june", true).has_value());
    REQUIRE(monthsOfYear->addBool("july", true).has_value());
    REQUIRE(monthsOfYear->addBool("august", false).has_value());
    REQUIRE(monthsOfYear->addBool("september", false).has_value());
    REQUIRE(monthsOfYear->addBool("october", false).has_value());
    REQUIRE(monthsOfYear->addBool("november", false).has_value());
    REQUIRE(monthsOfYear->addBool("december", true).has_value());
    REQUIRE(monthsOfYear->addBool("isInclusive", true).has_value());

    auto attrValue = tile->newObject();
    REQUIRE(attrValue->addField("monthsOfYear", monthsOfYear).has_value());
    REQUIRE(attr->addField("attributeValue", attrValue).has_value());

    auto inspection = InspectionConverter().convert(feature);
    auto const* monthsNode = findInspectionNodeByGeoJsonPath(
        *inspection,
        "attributes.layer.rules.ACTIVE_MONTHS.attributeValue.monthsOfYear");
    REQUIRE(monthsNode);
    auto labels = inspectionValueBubbleLabels(*monthsNode);
    REQUIRE(std::find(labels.begin(), labels.end(), "Jan-Feb,May-Jul,Dec") != labels.end());
    REQUIRE(std::find(labels.begin(), labels.end(), "isInclusive") != labels.end());
}

TEST_CASE("FeatureInspection exposes compact validity value bubbles", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("SPEED_LIMIT_METRIC");
    REQUIRE(attr->addField("value", int64_t(30)).has_value());
    attr->validity()->newFeatureId(
        tile->newFeatureId("Way", {{"wayId", 1}}),
        mapget::Validity::Positive);

    auto inspection = InspectionConverter().convert(feature);
    auto const* attrNode = findInspectionNodeByKey(*inspection, "SPEED_LIMIT_METRIC");
    REQUIRE(attrNode);
    auto labels = inspectionValueBubbleLabels(*attrNode);
    REQUIRE(std::find(labels.begin(), labels.end(), "30") != labels.end());
    REQUIRE(std::find(labels.begin(), labels.end(), "+ Way.1") != labels.end());
}

TEST_CASE("FeatureInspection resolves attribute-point validity details", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    mapget::model_ptr<mapget::Geometry> geometry;
    feature->geomOrNull()->forEachGeometry([&geometry](auto const& candidate) {
        geometry = candidate;
        return false;
    });
    REQUIRE(geometry);
    geometry->setName("centerline");

    auto const firstPoint = geometry->pointAt(0);
    auto const lastPoint = geometry->pointAt(1);
    auto sequence = tile->newAttrPointSequence(feature, geometry);
    sequence->appendAttrPoint(1, (firstPoint + lastPoint) * 0.5);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("INDEXED_RULE");
    attr->validity()->newAttrPointIndex(sequence, 1, mapget::Validity::Positive);
    attr->validity()->newAttrPointIndexRange(sequence, 0, 2, mapget::Validity::Negative);

    auto inspection = InspectionConverter().convert(feature);
    auto const* attrNode = findInspectionNodeByKey(*inspection, "INDEXED_RULE");
    REQUIRE(attrNode);
    auto const* validityNode = findInspectionDirectChildByKey(*attrNode, "validity");
    REQUIRE(validityNode);
    auto validityLabels = inspectionValueBubbleLabels(*validityNode);
    REQUIRE(std::find(validityLabels.begin(), validityLabels.end(), "+ Way.1 AP #1") != validityLabels.end());
    REQUIRE(std::find(validityLabels.begin(), validityLabels.end(), "- Way.1 AP #0–#2") != validityLabels.end());

    auto const& exactValidity = validityNode->at("children").at(0);
    auto const* exactFeatureId = findInspectionDirectChildByKey(exactValidity, "featureId");
    REQUIRE(exactFeatureId);
    REQUIRE(exactFeatureId->value("value", std::string{}) == "Way.1");
    REQUIRE_FALSE(exactFeatureId->contains("geoJsonPath"));

    auto const* exactIndex = findInspectionDirectChildByKey(exactValidity, "attrPointIndex");
    REQUIRE(exactIndex);
    REQUIRE(inspectionValueBubbleLabels(*exactIndex) == std::vector<std::string>{"AP #1"});
    auto const* sequenceId = findInspectionDirectChildByKey(*exactIndex, "sequence");
    REQUIRE(sequenceId);
    REQUIRE(sequenceId->at("value") == 0);
    REQUIRE(sequenceId->value("geoJsonPath", std::string{}).ends_with(
        "attrPointIndex.sequence.[\"$mapgetAttrPointSequence\"]"));
    REQUIRE(findInspectionDirectChildByKey(*exactIndex, "geometryName")
        ->value("value", std::string{}) == "centerline");
    REQUIRE(findInspectionDirectChildByKey(*exactIndex, "geometryIndex")->at("value") == 0);
    REQUIRE(findInspectionDirectChildByKey(*exactIndex, "positionCount")->at("value") == 3);
    REQUIRE(findInspectionDirectChildByKey(*exactIndex, "index")->at("value") == 1);
    REQUIRE(findInspectionDirectChildByKey(*exactIndex, "pointKind")
        ->value("value", std::string{}) == "ATTRIBUTE_POINT");
    REQUIRE_FALSE(findInspectionDirectChildByKey(*exactIndex, "pointKind")->contains("geoJsonPath"));
    REQUIRE(findInspectionDirectChildByKey(*exactIndex, "metricOffsetMeters")->at("value").get<double>() > 0.0);

    auto const& rangeValidity = validityNode->at("children").at(1);
    auto const* range = findInspectionDirectChildByKey(rangeValidity, "attrPointIndexRange");
    REQUIRE(range);
    REQUIRE(inspectionValueBubbleLabels(*range) == std::vector<std::string>{"AP #0–#2"});
    REQUIRE(findInspectionDirectChildByKey(*range, "start")->at("value") == 0);
    REQUIRE(findInspectionDirectChildByKey(*range, "end")->at("value") == 2);
    REQUIRE(findInspectionDirectChildByKey(*range, "startPointKind")
        ->value("value", std::string{}) == "SHAPE_POINT");
    REQUIRE(findInspectionDirectChildByKey(*range, "endPointKind")
        ->value("value", std::string{}) == "SHAPE_POINT");
}

TEST_CASE("FeatureInspection keeps complete validity bubbles local when values add more information", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attr = feature->attributeLayers()->newLayer("rules")->newAttribute("SPEED_LIMIT_METRIC");
    REQUIRE(attr->addField("value", int64_t(30)).has_value());
    attr->validity()->newDirection(mapget::Validity::Both);

    auto inspection = InspectionConverter().convert(feature);
    auto const* attrNode = findInspectionNodeByKey(*inspection, "SPEED_LIMIT_METRIC");
    REQUIRE(attrNode);
    auto attrLabels = inspectionValueBubbleLabels(*attrNode);
    REQUIRE(std::find(attrLabels.begin(), attrLabels.end(), "30") != attrLabels.end());
    REQUIRE(std::find(attrLabels.begin(), attrLabels.end(), "COMPLETE") == attrLabels.end());

    auto const* validityNode = findInspectionNodeByKey(*attrNode, "validity");
    REQUIRE(validityNode);
    auto validityLabels = inspectionValueBubbleLabels(*validityNode);
    REQUIRE(std::find(validityLabels.begin(), validityLabels.end(), "COMPLETE") != validityLabels.end());
}

TEST_CASE("FeatureInspection keeps attributes in model layers with source data references", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto attrLayer = feature->attributeLayers()->newLayer("RoadRulesLayer");
    auto speed = attrLayer->newAttribute("SPEED_LIMIT_METRIC");
    REQUIRE(speed->addField("value", int64_t(30)).has_value());
    speed->setSourceDataReferences(makeInspectionSourceDataRefs(*tile, "SourceData-RoadRulesLayer-3", 8));

    auto warning = attrLayer->newAttribute("WARNING_SIGN");
    REQUIRE(warning->addField("value", "YIELD").has_value());
    warning->setSourceDataReferences(makeInspectionSourceDataRefs(*tile, "SourceData-RoadRulesLayer-9", 24));

    auto inspection = InspectionConverter().convert(feature);
    auto const* rulesLayer = findInspectionNodeByKey(*inspection, "RoadRulesLayer");
    REQUIRE(rulesLayer);
    REQUIRE(rulesLayer->contains("children"));

    auto const& attributes = rulesLayer->at("children");
    REQUIRE(attributes.is_array());
    REQUIRE(attributes.size() == 2);
    REQUIRE(attributes.at(0).value("key", std::string{}) == "SPEED_LIMIT_METRIC");
    REQUIRE(attributes.at(1).value("key", std::string{}) == "WARNING_SIGN");

    auto const* speedNode = findInspectionNodeByKey(*rulesLayer, "SPEED_LIMIT_METRIC");
    REQUIRE(speedNode);
    REQUIRE(
        speedNode->value("geoJsonPath", std::string{}) ==
        "attributes.layer.RoadRulesLayer.SPEED_LIMIT_METRIC");
    REQUIRE(speedNode->value("hoverId", std::string{}) == "Way.1:attribute#0");
    REQUIRE(speedNode->contains("sourceDataReferences"));
    REQUIRE(
        speedNode->at("sourceDataReferences").at(0).value("mapTileKey", std::string{})
            .find("SourceData-RoadRulesLayer-3") != std::string::npos);

    auto const* warningNode = findInspectionNodeByKey(*rulesLayer, "WARNING_SIGN");
    REQUIRE(warningNode);
    REQUIRE(warningNode->value("hoverId", std::string{}) == "Way.1:attribute#1");
    REQUIRE(
        warningNode->at("sourceDataReferences").at(0).value("mapTileKey", std::string{})
            .find("SourceData-RoadRulesLayer-9") != std::string::npos);
}

TEST_CASE("FeatureInspection attaches nested source references to their object", "[erdblick.inspection]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42., 11., 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto category = tile->newObject(2, true);
    REQUIRE(category->addField("catId", tile->newValue(int64_t{17})).has_value());
    REQUIRE(category->addField(
        "_sourceData",
        makeInspectionSourceDataRefs(*tile, "SourceData-Classic-poiCategoryTable", 32))
        .has_value());
    auto attr = feature->attributeLayers()->newLayer("Categories")
        ->newAttribute("category");
    REQUIRE(attr->addField("resolved", category).has_value());

    auto inspection = InspectionConverter().convert(feature);
    auto const* resolved = findInspectionNodeByKey(*inspection, "resolved");
    REQUIRE(resolved);
    REQUIRE(resolved->contains("sourceDataReferences"));
    REQUIRE(
        resolved->at("sourceDataReferences").at(0)
            .value("mapTileKey", std::string{})
            .find("SourceData-Classic-poiCategoryTable") != std::string::npos);
    REQUIRE_FALSE(findInspectionDirectChildByKey(*resolved, "_sourceData"));
}

TEST_CASE("FeatureInspection copies relation search paths", "[erdblick.inspection]")
{
    auto tile = std::make_shared<mapget::TileFeatureLayer>(
        mapget::TileId::fromWgs84(42., 11., 13),
        "RelationInspectionNode",
        "RelationInspectionMap",
        relationTestLayerInfo(),
        std::make_shared<simfil::StringPool>());
    tile->setIdPrefix({{"areaId", "Area"}});

    auto const center = mapget::Point(tile->tileId().centerWgs84());
    auto source = tile->newFeature("Diamond", {{"diamondId", 1}});
    source->addLine({
        {center.x - 0.0005, center.y, 0.0},
        {center.x + 0.0005, center.y, 0.0},
    });
    auto relation = source->addRelation(
        "hasPoi",
        "PointOfInterest",
        {{"areaId", "Area"}, {"pointId", 200}});
    relation->sourceValidity()->newDirection(mapget::Validity::Direction::Positive);
    relation->targetValidity()->newDirection(mapget::Validity::Direction::Negative);
    source->addRelation(
        "hasPoi",
        "PointOfInterest",
        {{"areaId", "Area"}, {"pointId", 201}});

    auto inspection = InspectionConverter().convert(source);

    auto const* relationGroup = findInspectionNodeByKey(*inspection, "hasPoi");
    REQUIRE(relationGroup);
    REQUIRE(relationGroup->value("geoJsonPath", std::string{}) == "relations.*{name = \"hasPoi\"}");

    auto const relationPath = std::string{"select(relations.*{name = \"hasPoi\"}, 0)"};
    auto const secondRelationPath = std::string{"select(relations.*{name = \"hasPoi\"}, 1)"};
    auto const* relationRow = findInspectionNodeByGeoJsonPath(*inspection, relationPath);
    REQUIRE(relationRow);
    REQUIRE(relationRow->value("hoverId", std::string{}) == source->id()->toString() + ":relation#0:validity#0");
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, secondRelationPath));

    auto const* targetRow = findInspectionNodeByGeoJsonPath(*inspection, relationPath + ".target");
    REQUIRE(targetRow);
    REQUIRE(targetRow->value("value", std::string{}).find("PointOfInterest") != std::string::npos);
    REQUIRE(targetRow->value("type", 0U) == static_cast<uint32_t>(InspectionConverter::ValueType::FeatureId));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, secondRelationPath + ".target"));

    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, relationPath + ".sourceValidity.direction"));
    REQUIRE(findInspectionNodeByGeoJsonPath(*inspection, relationPath + ".targetValidity.direction"));
    auto const* targetValidity = findInspectionDirectChildByKey(*relationRow, "targetValidity");
    REQUIRE(targetValidity);
    REQUIRE(targetValidity->value("hoverId", std::string{}) == source->id()->toString() + ":relation#0:validity#0");
    auto relationBubbles = relationRow->at("valueBubbles");
    REQUIRE(relationBubbles.is_array());
    auto const& relationBubble = relationBubbles.at(0);
    REQUIRE(relationBubble.at("children").is_array());
    auto const targetValidityNodeId = targetValidity->value("nodeId", std::string{});
    auto const& relationBubbleChildren = relationBubble.at("children");
    REQUIRE(relationBubbleChildren.size() == 3);
    REQUIRE(relationBubbleChildren.at(0).value("label", std::string{}) == "+");
    REQUIRE(relationBubbleChildren.at(2).value("label", std::string{}) == "-");
    auto targetFeatureBubble = std::find_if(
        relationBubbleChildren.begin(),
        relationBubbleChildren.end(),
        [](auto const& bubble) { return bubble.value("kind", std::string{}) == "feature-id"; });
    REQUIRE(targetFeatureBubble != relationBubbleChildren.end());
    REQUIRE(targetFeatureBubble->value("hoverTargetNodeId", std::string{}) == targetValidityNodeId);
    REQUIRE_FALSE(findInspectionNodeByGeoJsonPath(*inspection, relationPath + ".target.sourceValidity.direction"));
}

TEST_CASE("FeatureInspection renders relation references like relation rows", "[erdblick.inspection]")
{
    auto tile = std::make_shared<mapget::TileFeatureLayer>(
        mapget::TileId::fromWgs84(42., 11., 13),
        "RelationReferenceInspectionNode",
        "RelationReferenceInspectionMap",
        relationTestLayerInfo(),
        std::make_shared<simfil::StringPool>());
    tile->setIdPrefix({{"areaId", "Area"}});

    auto const center = mapget::Point(tile->tileId().centerWgs84());
    auto source = tile->newFeature("Diamond", {{"diamondId", 1}});
    source->addLine({
        {center.x - 0.0005, center.y, 0.0},
        {center.x + 0.0005, center.y, 0.0},
    });
    auto relation = source->addRelation(
        "hasPoi",
        "PointOfInterest",
        {{"areaId", "Area"}, {"pointId", 200}});
    relation->targetValidity()->newDirection(mapget::Validity::Direction::Negative);

    auto relationRefEnvelope = tile->newObject();
    REQUIRE(relationRefEnvelope->addField("primary", tile->newRelationReference(relation)).has_value());
    auto attr = source->attributeLayers()->newLayer("rules")->newAttribute("TURN_RESTRICTION");
    REQUIRE(attr->addField("attributeValue", relationRefEnvelope).has_value());

    auto inspection = InspectionConverter().convert(source);
    auto const* refNode = findInspectionNodeByGeoJsonPath(
        *inspection,
        "attributes.layer.rules.TURN_RESTRICTION.attributeValue.primary");
    REQUIRE(refNode);
    REQUIRE(refNode->value("hoverId", std::string{}) == source->id()->toString() + ":relation#0:validity#0");
    REQUIRE(refNode->value("type", 0U) == static_cast<uint32_t>(InspectionConverter::ValueType::Null));

    auto const* targetRow = findInspectionNodeByGeoJsonPath(
        *inspection,
        "attributes.layer.rules.TURN_RESTRICTION.attributeValue.primary.target");
    REQUIRE(targetRow);
    REQUIRE(targetRow->value("value", std::string{}).find("PointOfInterest") != std::string::npos);
    REQUIRE(targetRow->value("type", 0U) == static_cast<uint32_t>(InspectionConverter::ValueType::FeatureId));
    REQUIRE(findInspectionDirectChildByKey(*refNode, "targetValidity"));

    auto relationBubbles = refNode->at("valueBubbles");
    REQUIRE(relationBubbles.is_array());
    REQUIRE(relationBubbles.at(0).at("children").is_array());
    auto const& relationBubbleChildren = relationBubbles.at(0).at("children");
    auto targetFeatureBubble = std::find_if(
        relationBubbleChildren.begin(),
        relationBubbleChildren.end(),
        [](auto const& bubble) { return bubble.value("kind", std::string{}) == "feature-id"; });
    REQUIRE(targetFeatureBubble != relationBubbleChildren.end());
    REQUIRE(targetFeatureBubble->value("hoverTargetNodeId", std::string{}).empty() == false);
}

TEST_CASE("TileLayerParser clears string-pool offsets when datasource info is replaced", "[erdblick.parser]")
{
    TileLayerParser parser;
    parser.addFieldDict(serializedStringPool("ReloadedNode", "stale-field-name"));

    auto offsetsBeforeReload = parser.getFieldDictOffsets();
    REQUIRE(offsetsBeforeReload.contains("ReloadedNode"));

    parser.setDataSourceInfo(SharedUint8Array("[]"));

    auto offsetsAfterReload = parser.getFieldDictOffsets();
    REQUIRE_FALSE(offsetsAfterReload.contains("ReloadedNode"));
}

TEST_CASE("TileLayerParser appends ready maps without invalidating live dictionaries or metadata", "[erdblick.parser]")
{
    TileLayerParser parser;
    auto layerInfo = lineTestLayerInfo();
    auto schema = layerInfo->schemaOwner();
    std::ostringstream artifact;
    REQUIRE(schema->write(artifact));
    parser.installMapSchema(SharedUint8Array(artifact.str()), std::string(schema->schemaId()));
    // Canonical metadata contains only a graph reference. Feature identities
    // are supplied by the separately installed artifact, including on append.
    auto first = nlohmann::json{
        {"mapId", "First"},
        {"stringPoolId", "FirstPool"},
        {"schemaId", schema->schemaId()},
        {"layers", {{"LineLayer", layerInfo->toJson()}}}};
    auto second = first;
    second["mapId"] = "Second";
    second["stringPoolId"] = "SecondPool";
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({first}).dump()));
    parser.addFieldDict(serializedStringPool("FirstPool", "retained-field"));
    auto offsets = parser.getFieldDictOffsets();
    auto targets = parser.filterFeatureJumpTargets("Way.7");
    REQUIRE(targets.size() == 1);
    auto originalLayerInfo = targets.front().jumpTarget_.layerInfo_;
    SharedUint8Array dictionaryBefore;
    parser.getFieldDict(dictionaryBefore, "FirstPool");

    auto change = [&](nlohmann::json added, nlohmann::json removed = nlohmann::json::array())
    {
        parser.applyDataSourceChanges(SharedUint8Array(nlohmann::json{
            {"removedMapIds", removed},
            {"addedSources", added}}.dump()));
    };

    SECTION("new maps extend the index while retaining existing dictionary bytes and layer pointers")
    {
        change(nlohmann::json::array({second}));
        auto updated = parser.filterFeatureJumpTargets("Way.7");
        REQUIRE(updated.size() == 1);
        REQUIRE(updated.front().jumpTarget_.maps_ == std::vector<std::string>{"First", "Second"});
        REQUIRE(updated.front().jumpTarget_.layerInfo_ == originalLayerInfo);
        REQUIRE(parser.getFieldDictOffsets() == offsets);
        SharedUint8Array dictionaryAfter;
        parser.getFieldDict(dictionaryAfter, "FirstPool");
        REQUIRE(dictionaryAfter.toString() == dictionaryBefore.toString());
    }

    SECTION("a tile arriving before its map cannot poison subsequent registration")
    {
        mapget::TileFeatureLayer earlyTile(
            mapget::TileId::fromWgs84(11., 48., 13),
            "SecondPool",
            "Second",
            layerInfo,
            std::make_shared<mapget::StringPool>("SecondPool"));
        std::ostringstream bytes;
        REQUIRE(earlyTile.write(bytes));
        REQUIRE_THROWS(parser.readTileLayerMetadata(SharedUint8Array(bytes.str())));

        REQUIRE_NOTHROW(change(nlohmann::json::array({second})));
        REQUIRE(parser.readTileLayerMetadata(SharedUint8Array(bytes.str())).mapName == "Second");
        REQUIRE(parser.getFieldDictOffsets() == offsets);
    }

    SECTION("a rejected replacement does not partially install earlier maps from the same batch")
    {
        REQUIRE_THROWS(change(nlohmann::json::array({second, first})));
        auto unchanged = parser.filterFeatureJumpTargets("Way.7");
        REQUIRE(unchanged.front().jumpTarget_.maps_ == std::vector<std::string>{"First"});
        REQUIRE(parser.getFieldDictOffsets() == offsets);
        // The rejected batch did not install Second, so it can still be added.
        REQUIRE_NOTHROW(change(nlohmann::json::array({second})));
    }
    SECTION("retiring a sibling preserves the first lazy pick, including an add-on dictionary")
    {
        change(nlohmann::json::array({second}));
        parser.addFieldDict(serializedStringPool("SecondPool", "retired-field"));
        // Rendering reads metadata and retains bytes; the main-thread model is
        // only decoded on first hover, potentially after an unrelated edit.
        auto strings = std::make_shared<mapget::StringPool>("FirstPlusAddon");
        auto subset = std::make_shared<mapget::TileSubsetLayer>(
            mapget::TileId::fromWgs84(11., 48., 13),
            "FirstPlusAddon",
            "First",
            layerInfo,
            strings,
            "roads",
            1);
        auto channel = subset->newChannel("features", mapget::Scope::Feature, 0, {}, {});
        channel->newFeatureEntry(
            subset->newFeatureId("Way", {{"wayId", int64_t{7}}}),
            subset->newGeometryCollection(0),
            {});
        std::ostringstream payload;
        REQUIRE(subset->write(payload));
        std::ostringstream dictionary;
        REQUIRE(strings->write(dictionary, 0));
        TileLayerParser missingDictionaryParser;
        missingDictionaryParser
            .installMapSchema(SharedUint8Array(artifact.str()), std::string(schema->schemaId()));
        missingDictionaryParser
            .setDataSourceInfo(SharedUint8Array(nlohmann::json::array({first}).dump()));
        auto withoutDictionary =
            missingDictionaryParser.readTileSubsetLayer(SharedUint8Array(payload.str()));
        REQUIRE_THROWS_WITH(
            withoutDictionary.resolvePick(0, 0, 0),
            Catch::Matchers::ContainsSubstring(
                "is missing from dictionary 'FirstPlusAddon' for map 'First' layer 'LineLayer'"));
        parser.addFieldDict(SharedUint8Array(dictionary.str()));
        REQUIRE(parser.readTileLayerMetadata(SharedUint8Array(payload.str())).mapName == "First");
        auto oldSecondPool = parser.cachedStrings_->getStringPool("SecondPool");

        change(nlohmann::json::array(), nlohmann::json::array({"Second"}));

        auto decoded = parser.readTileSubsetLayer(SharedUint8Array(payload.str()));
        REQUIRE(decoded.resolvePick(0, 0, 0)["featureId"] == "Way.7");
        REQUIRE(
            parser.filterFeatureJumpTargets("Way.7").front().jumpTarget_.layerInfo_ ==
            originalLayerInfo);
        auto retained = parser.getFieldDictOffsets();
        REQUIRE(retained.contains("FirstPool"));
        REQUIRE(retained.contains("FirstPlusAddon"));
        REQUIRE_FALSE(retained.contains("SecondPool"));
        // Existing decoded models may still own the retired dictionary. Removing
        // the cache entry must not erase strings through those shared owners.
        REQUIRE(oldSecondPool->resolve(oldSecondPool->get("retired-field")) == "retired-field");
    }

    SECTION("failed replacement leaves the old catalog and dictionary untouched")
    {
        auto invalid = second;
        invalid["schemaId"] = "missing-schema";
        REQUIRE_THROWS(change(nlohmann::json::array({invalid}), nlohmann::json::array({"First"})));
        REQUIRE(parser.info_.contains("First"));
        REQUIRE(parser.getFieldDictOffsets() == offsets);
        REQUIRE(
            parser.filterFeatureJumpTargets("Way.7").front().jumpTarget_.layerInfo_ ==
            originalLayerInfo);
    }

    SECTION("replacement retires the old namespace and binds the new one")
    {
        auto replacement = first;
        replacement["stringPoolId"] = "NewFirstPool";
        change(nlohmann::json::array({replacement}), nlohmann::json::array({"First"}));
        REQUIRE(parser.info_.at("First").stringPoolId_ == "NewFirstPool");
        REQUIRE_FALSE(parser.getFieldDictOffsets().contains("FirstPool"));
    }
}

TEST_CASE(
    "Invalid dictionary frames propagate without poisoning reconnect offsets",
    "[erdblick.parser]")
{
    TileLayerParser parser;
    auto const valid = serializedStringPool("Pool", "complete-field").toString();
    auto truncated = valid.substr(0, valid.size() - 1);
    // Keep the outer frame valid: the fault is inside the dictionary decoder,
    // whose error used to be printed and swallowed by TileLayerParser.
    auto frame = [](std::string const& payload)
    {
        std::string result;
        mapget::TileLayerStream::StringPoolOffsetMap offsets;
        mapget::TileLayerStream::Writer
            writer([&](std::string bytes, auto) { result = std::move(bytes); }, offsets);
        writer.sendStatus(payload);
        result.at(6) = static_cast<char>(mapget::TileLayerStream::MessageType::StringPool);
        return SharedUint8Array(result);
    };
    auto pool = parser.cachedStrings_->getStringPool("Pool");
    auto const offsets = parser.getFieldDictOffsets();
    REQUIRE_THROWS(parser.readFieldDictUpdate(frame(truncated)));
    REQUIRE(parser.getFieldDictOffsets() == offsets);
    REQUIRE_THROWS(parser.addFieldDict(SharedUint8Array(truncated)));
    REQUIRE(parser.getFieldDictOffsets() == offsets);
    REQUIRE_NOTHROW(parser.readFieldDictUpdate(frame(valid)));
    REQUIRE(pool->resolve(pool->get("complete-field")) == "complete-field");
}

TEST_CASE("TileLayerParser exposes the tile lifetime in milliseconds", "[erdblick.parser]")
{
    using namespace std::chrono;

    TileLayerParser parser;
    auto tile = TestDataProvider(parser).getTestLayer(42., 11., 13);
    constexpr int64_t expectedTimestampMs = 1'725'000'123'456;
    tile->setTimestamp(system_clock::time_point(milliseconds(expectedTimestampMs)));
    tile->setTtl(milliseconds(4'500));
    tile->addWarning("Duplicate feature retained");
    tile->setError("temporary outage");

    std::ostringstream stream;
    REQUIRE(tile->write(stream));

    auto metadata = parser.readTileLayerMetadata(SharedUint8Array(stream.str()));
    REQUIRE(metadata.conversionTimestampMs == static_cast<double>(expectedTimestampMs));
    REQUIRE(metadata.ttlMs == 4'500.0);
    REQUIRE(metadata.warnings == nlohmann::json::array({"Duplicate feature retained"}));
    REQUIRE(metadata.error == "temporary outage");

    tile->setTtl(milliseconds::zero());
    std::ostringstream zeroStream;
    REQUIRE(tile->write(zeroStream));
    REQUIRE(
        parser.readTileLayerMetadata(
            SharedUint8Array(zeroStream.str())).ttlMs == 0.0);

    tile->setTtl(std::nullopt);
    tile->setError(std::nullopt);
    std::ostringstream absentStream;
    REQUIRE(tile->write(absentStream));
    REQUIRE(std::isnan(
        parser.readTileLayerMetadata(
            SharedUint8Array(absentStream.str())).ttlMs));
}

TEST_CASE("TileLayerParser exposes subset identity and lifetime", "[erdblick.parser]")
{
    using namespace std::chrono;

    TileLayerParser parser;
    auto source = TestDataProvider(parser).getTestLayer(42., 11., 13);
    source->setTimestamp(
        system_clock::time_point{milliseconds{1'725'000'123'456}});
    source->setTtl(milliseconds{875});
    source->addWarning("Subset source warning");
    auto subset = std::make_shared<mapget::TileSubsetLayer>(
        source->tileId(),
        source->stringPoolId(),
        source->mapId(),
        source->layerInfo(),
        source->strings(),
        "styled:test",
        17);
    subset->adoptSourceInfo(*source);

    std::ostringstream stream;
    REQUIRE(subset->write(stream));
    auto metadata = parser.readTileSubsetLayerMetadata(
        SharedUint8Array(stream.str()));

    REQUIRE(metadata.filterId == "styled:test");
    REQUIRE(metadata.generation == 17);
    REQUIRE(metadata.layer.conversionTimestampMs == 1'725'000'123'456.0);
    REQUIRE(metadata.layer.ttlMs == 875.0);
    REQUIRE(metadata.layer.warnings == nlohmann::json::array({"Subset source warning"}));
    REQUIRE(metadata.layer.error.empty());
}

TEST_CASE("Feature search auto-scope accepts one attribute across different attribute layers", "[erdblick.search]")
{
    auto datasource = nlohmann::json{
        {"stringPoolId", "SearchScopeNode"},
        {"mapId", "SearchScopeMap"},
        {"layers", {
            {"Lane", speedLimitLayerInfoJson("Lane", "Lane", "LaneRulesLayer")},
            {"Road", speedLimitLayerInfoJson("Road", "Road", "RoadRulesLayer")}
        }}
    };

    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({datasource}).dump()));
    auto const options = nlohmann::json::object();

    REQUIRE(parser.isAttributeScopeSearchQuery("**.speedLimitKmh", options));
    REQUIRE(parser.isAttributeScopeSearchQuery("**.speedLimitKmh > 80", options));
    REQUIRE(parser.isAttributeScopeSearchQuery("SPEED_LIMIT_METRIC", options));
    REQUIRE(parser.isAttributeScopeSearchQuery("\"SPEED_LIMIT_METRIC\"", options));
    REQUIRE(parser.isAttributeScopeSearchQuery("SPEED_LIMIT_METRIC > 80", options));

    auto scopes = parser.getAttributeScopeForQuery("**.speedLimitKmh", options);
    REQUIRE(scopes.is_array());
    REQUIRE(scopes.size() == 2);

    auto comparisonScopes = parser.getAttributeScopeForQuery("**.speedLimitKmh > 80", options);
    REQUIRE(comparisonScopes.is_array());
    REQUIRE(comparisonScopes.size() == 2);

    auto standaloneScopes = parser.getAttributeScopeForQuery("SPEED_LIMIT_METRIC", options);
    REQUIRE(standaloneScopes.is_array());
    REQUIRE(standaloneScopes.size() == 2);

    auto quotedStandaloneScopes = parser.getAttributeScopeForQuery("\"SPEED_LIMIT_METRIC\"", options);
    REQUIRE(quotedStandaloneScopes.is_array());
    REQUIRE(quotedStandaloneScopes.size() == 2);

    auto shorthandScopes = parser.getAttributeScopeForQuery("SPEED_LIMIT_METRIC > 80", options);
    REQUIRE(shorthandScopes.is_array());
    REQUIRE(shorthandScopes.size() == 2);

    std::set<std::tuple<std::string, std::string, std::string>> scopeKeys;
    for (auto const& scope : scopes) {
        REQUIRE(scope.at("attrName") == "SPEED_LIMIT_METRIC");
        scopeKeys.emplace(
            scope.at("layerId").get<std::string>(),
            scope.at("featureType").get<std::string>(),
            scope.at("attrLayerName").get<std::string>());
    }

    REQUIRE(scopeKeys.contains({"Lane", "Lane", "LaneRulesLayer"}));
    REQUIRE(scopeKeys.contains({"Road", "Road", "RoadRulesLayer"}));

    // The editor receives a portable expression. Per-source plans already
    // carry their map/layer separately, so their predicates need no source or
    // feature-type guards. The current artifact still validates each plan.
    auto choices = parser.prepareSearchQuery("SPEED_LIMIT_METRIC", "auto", options);
    REQUIRE(choices.size() == 2);
    for (auto const& choice : choices) {
        CHECK(choice.at("expression") == "**.SPEED_LIMIT_METRIC");
        CHECK(choice.at("query") == "$name == \"SPEED_LIMIT_METRIC\"");
        CHECK_FALSE(choice.at("schemaId").get<std::string>().empty());
        CHECK_FALSE(choice.at("attributeScopes").front().contains("queriedPaths"));
    }
    auto explicitQuery = parser.prepareSearchQuery("**.speedLimitKmh > 80", "auto", options);
    REQUIRE(explicitQuery.size() == 2);
    for (auto const& branch : explicitQuery) {
        CHECK(branch.at("expression") == "**.speedLimitKmh > 80");
        CHECK(branch.at("query") == "**.speedLimitKmh > 80");
        CHECK(branch.at("matchedFieldNames") == nlohmann::json::array({"speedLimitKmh"}));
        CHECK(
            branch.at("attributeScopes").front().at("queriedPaths") ==
            nlohmann::json::array({"attributeValue.speedLimitKmh"}));
    }
}

TEST_CASE(
    "Prepared style fields keep query paths separate from conservative owners",
    "[erdblick.search]")
{
    auto layer = speedLimitLayerInfoJson("Road", "Road", "Rules");
    auto& attribute = layer["featureModelSchema"]["$defs"]["SpeedLimitMetric"]["properties"];
    attribute["sign"] = {
        {"type", "object"},
        {"properties", {{"value", {{"type", "string"}, {"enum", {"SPEED_LIMIT", "ANIMALS"}}}}}}};
    attribute["reference"] = {
        {"type", "object"},
        {"properties", {{"value", {{"type", "integer"}}}}}};
    auto datasource = nlohmann::json{
        {"stringPoolId", "PreparedFields"},
        {"mapId", "Map"},
        {"layers", {{"Road", layer}}}};
    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({datasource}).dump()));

    auto prepared =
        parser.prepareSearchQuery("**.value == \"SPEED_LIMIT\"", "auto", nlohmann::json::object());
    REQUIRE(prepared.size() == 1);
    REQUIRE(prepared.front().at("attributeScopes").size() == 1);
    CHECK(
        prepared.front().at("attributeScopes").front().at("queriedPaths") ==
        nlohmann::json::array({"sign.value"}));
    // Query evidence does not shrink the reusable field picker inventory.
    auto inventory = parser.searchStyleFieldsForQuery(
        "",
        "attribute",
        {{"recursive", true},
         {"values", "scalar"},
         {"preparedContexts", prepared.front().at("attributeScopes")}});
    CHECK(std::ranges::any_of(
        inventory.at("fields"),
        [](auto const& field) { return field.at("path") == "reference.value"; }));
}

TEST_CASE("Style fields use normalized attribute owners and the native payload scalar", "[erdblick.search]")
{
    auto layer = speedLimitLayerInfoJson("Road", "Road", "Rules");
    auto& definitions = layer["featureModelSchema"]["$defs"];
    // Two named owners share a physical payload. A shared enum also contains
    // the requested name: leaf/enum discovery would incorrectly include both.
    definitions["RulesLayer"]["properties"]["OTHER_SPEED"] = {{"$ref", "#/$defs/SpeedLimitMetric"}};
    // The shared definition has no single type code; its two container edges
    // supply the names, as they do in a shared native payload declaration.
    definitions["SpeedLimitMetric"]["x-mapget"].erase("attributeTypeCode");
    definitions["SpeedLimitMetric"]["properties"]["conditions"]["properties"]["kind"] = {
        {"type", "string"}, {"enum", {"SPEED_LIMIT_METRIC", "OTHER_SPEED"}}};
    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({{
        {"stringPoolId", "StyleOwners"}, {"mapId", "StyleOwners"}, {"layers", {{"Road", layer}}}
    }}).dump()));

    auto options = nlohmann::json{{"values", "scalar"}};
    for (auto const* scope : {"auto", "attribute"}) {
        auto inventory = parser.searchStyleFieldsForQuery("SPEED_LIMIT_METRIC", scope, options);
        REQUIRE(inventory.at("contexts").size() == 1);
        auto const& owner = inventory.at("contexts").front();
        CHECK(owner.at("attrName") == "SPEED_LIMIT_METRIC");
        CHECK(owner.at("primaryValuePath") == "attributeValue.speedLimitKmh");
        CHECK(std::ranges::any_of(inventory.at("fields"), [](auto const& field) {
            return field.at("path") == "attributeValue.speedLimitKmh";
        }));
    }

    // A deliberately broad attribute search still exposes both use sites;
    // sharing a payload must never collapse distinct automatic-rule guards.
    auto broad = parser.searchStyleFieldsForQuery("true", "attribute", options);
    REQUIRE(broad.at("contexts").size() == 2);
    std::set<std::string> names;
    for (auto const& owner : broad.at("contexts"))
        names.insert(owner.at("attrName").get<std::string>());
    CHECK(names == std::set<std::string>{"SPEED_LIMIT_METRIC", "OTHER_SPEED"});
}

TEST_CASE(
    "Prepared style owners bypass broad query re-inference",
    "[erdblick.search][search-preparation]")
{
    auto layer = speedLimitLayerInfoJson("Road", "Road", "Rules");
    auto& definitions = layer["featureModelSchema"]["$defs"];
    definitions["SpeedLimitMetric"]["x-mapget"].erase("attributeTypeCode");
    for (unsigned i = 0; i < 12; ++i)
        definitions["RulesLayer"]["properties"]["OTHER_" + std::to_string(i)] = {
            {"$ref", "#/$defs/SpeedLimitMetric"}};
    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(
        nlohmann::json::array({{{"mapId", "PreparedOwners"}, {"layers", {{"Road", layer}}}},
                               {{"mapId", "OtherMap"}, {"layers", {{"Road", layer}}}}})
            .dump()));
    auto const query = "$feature.mapId == 'PreparedOwners' and true";
    auto normalized = parser.normalizeSearchQuery(query, "attribute", nlohmann::json::object());
    REQUIRE(normalized.at("rewriteSuppressed") == false);
    REQUIRE(normalized.at("normalizedQuery") == query);
    auto inventory = parser.searchStyleFieldsForQuery(
        query,
        "attribute",
        {{"values", "scalar"},
         {"context",
          {{"mapId", "PreparedOwners"},
           {"layerId", "Road"},
           {"featureType", "Road"},
           {"attrName", "SPEED_LIMIT_METRIC"},
           {"attrLayerName", "Rules"}}}});
    REQUIRE(inventory.at("contexts").size() == 1);
    CHECK(inventory.at("contexts")[0].at("attrName") == "SPEED_LIMIT_METRIC");
    CHECK(std::ranges::any_of(
        inventory.at("fields"),
        [](auto const& field) { return field.at("path") == "attributeValue.speedLimitKmh"; }));

    // Prepared owners are the authority for discovery. The predicate need not
    // be parsed again, and two maps share one projected scalar metadata table.
    auto owners = nlohmann::json::array();
    for (auto const* map : {"PreparedOwners", "OtherMap"}) {
        owners.push_back(
            {{"mapId", map},
             {"layerId", "Road"},
             {"featureType", "Road"},
             {"attrName", "SPEED_LIMIT_METRIC"},
             {"attrLayerName", "Rules"}});
    }
    owners.push_back(owners.front());  // Duplicate references must not duplicate fields.
    auto const batch = parser.searchStyleFieldsForQuery(
        "deliberately invalid (",
        "attribute",
        {{"values", "scalar"}, {"preparedContexts", owners}});
    CHECK(batch.at("contexts").size() == 2);
    CHECK(batch.at("types") == inventory.at("types"));
    CHECK(batch.at("fields").size() == inventory.at("fields").size());
    for (auto const& field : batch.at("fields"))
        CHECK(field.at("contexts").size() == 2);

    auto const empty = parser.searchStyleFieldsForQuery(
        "true",
        "attribute",
        {{"preparedContexts", nlohmann::json::array()}});
    CHECK(empty.at("fields").empty());
    CHECK_THROWS_AS(
        parser.searchStyleFieldsForQuery(
            "true",
            "attribute",
            {{"preparedContexts", {{{"mapId", "OtherMap"}}}}}),
        std::invalid_argument);
}

TEST_CASE("Feature search auto-scope accepts Classic direct speed-limit fields", "[erdblick.search]")
{
    auto datasource = nlohmann::json{
        {"stringPoolId", "ClassicScopeNode"},
        {"mapId", "ClassicScopeMap"},
        {"layers", {
            {"NDS.Classic-Routing", classicSpeedLimitLayerInfoJson()}
        }}
    };

    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({datasource}).dump()));
    auto const options = nlohmann::json{
        {"selectedMapLayers", nlohmann::json::array({
            {
                {"mapId", "ClassicScopeMap"},
                {"layerId", "NDS.Classic-Routing"}
            }
        })}
    };

    REQUIRE(parser.isAttributeScopeSearchQuery("speedLimit < 80", options));
    REQUIRE(parser.isAttributeScopeSearchQuery("**.speedLimit", options));
    REQUIRE(parser.isAttributeScopeSearchQuery("**.speedLimit < 80", options));

    auto scopes = parser.getAttributeScopeForQuery("**.speedLimit < 80", options);
    REQUIRE(scopes.is_array());
    REQUIRE(scopes.size() == 1);
    REQUIRE(scopes.front().at("attrName") == "SPEED_LIMIT");
    REQUIRE(scopes.front().at("attrLayerName") == "Guidance");
    REQUIRE(scopes.front().at("featureType") == "Link");
    REQUIRE(scopes.front().at("mapId") == "ClassicScopeMap");
    REQUIRE(scopes.front().at("layerId") == "NDS.Classic-Routing");

    auto inventory = parser.searchStyleFieldsForQuery("**.speedLimit < 80", "auto", options);
    auto const& styleFields = inventory.at("fields");
    auto speedLimitField = std::ranges::find_if(styleFields, [](auto const& field) {
        return field.at("path") == "speedLimit";
    });
    REQUIRE(speedLimitField != styleFields.end());
    auto const& metadata = inventory.at("types").at(speedLimitField->at("metadata").get<size_t>());
    REQUIRE(metadata.at("valueKind") == "integer");
    REQUIRE(metadata.at("numericRange").at("min").get<double>() == 0.0);
    REQUIRE(metadata.at("numericRange").at("max").get<double>() == 255.0);
    for (auto const& index : speedLimitField->at("contexts"))
        REQUIRE(inventory.at("contexts").at(index.get<size_t>()).at("attrName") == "SPEED_LIMIT");
    REQUIRE(std::ranges::none_of(styleFields, [](auto const& field) {
        return field.at("path").template get<std::string>().starts_with("$feature");
    }));
    REQUIRE(std::ranges::any_of(styleFields, [](auto const& field) {
        return field.at("path") == "$name";
    }));
}

TEST_CASE("Feature styling preserves JSON metadata through the attributes alias", "[erdblick.search]")
{
    auto layer = classicSpeedLimitLayerInfoJson();
    auto& definitions = layer["featureModelSchema"]["$defs"];
    definitions["GuidanceLayer"]["properties"]["SPEED_LIMIT"]["anyOf"][1]["items"] = {
        {"$ref", "#/$defs/GuidanceLayer/properties/SPEED_LIMIT/anyOf/0"}
    };
    definitions["FeatureProperties"]["properties"]["nested"] = {
        {"type", "object"},
        {"properties", {
            {"attributes", {{"type", "boolean"}}},
            {"properties", {{"type", "string"}, {"enum", {"A", "B"}}}},
            {"laneGroup", {
                {"$ref", "#/$defs/LaneGroup"}
            }}
        }}
    };
    definitions["LaneGroup"] = {
        {"type", "object"},
        {"properties", {{"numLaneConnectivityElements", {
            {"type", "integer"}, {"minimum", 0}, {"maximum", 65535}
        }}}}
    };
    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({{
        {"stringPoolId", "AliasTest"}, {"mapId", "AliasMap"},
        {"layers", {{"NDS.Classic-Routing", layer}}}
    }}).dump()));
    auto inventory = parser.searchStyleFieldsForQuery("true", "feature", nlohmann::json::object());
    auto const& fields = inventory.at("fields");
    for (auto const& suffix : {
             "layer.Guidance.SPEED_LIMIT.speedLimit", "nested.attributes",
             "nested.properties", "nested.laneGroup.numLaneConnectivityElements"}) {
        INFO(suffix);
        auto alias = std::ranges::find_if(fields, [&](auto const& field) {
            return field.at("path") == std::string("attributes.") + suffix;
        });
        REQUIRE(alias != fields.end());
        auto const& metadata = inventory.at("types").at(alias->at("metadata").get<size_t>());
        REQUIRE(metadata.at("valueKind") != "unknown");
    }
    REQUIRE(std::ranges::none_of(fields, [](auto const& field) {
        return field.at("path").template get<std::string>().starts_with("properties.");
    }));
}

TEST_CASE("Feature search auto-scope keeps all shared enum attribute scopes", "[erdblick.search]")
{
    auto datasource = nlohmann::json{
        {"stringPoolId", "WarningSignScopeNode"},
        {"mapId", "WarningSignScopeMap"},
        {"layers", {
            {"Road", warningSignLayerInfoJson()}
        }}
    };

    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({datasource}).dump()));
    auto const options = nlohmann::json::object();

    REQUIRE(parser.isAttributeScopeSearchQuery("SPEED_LIMIT_END", options));

    auto scopes = parser.getAttributeScopeForQuery("SPEED_LIMIT_END", options);
    REQUIRE(scopes.is_array());
    REQUIRE(scopes.size() == 2);

    std::set<std::string> attrNames;
    for (auto const& scope : scopes) {
        attrNames.insert(scope.at("attrName").get<std::string>());
        REQUIRE(scope.at("attrLayerName") == "RoadRulesLayer");
    }
    REQUIRE(attrNames.contains("WARNING_SIGN"));
    REQUIRE(attrNames.contains("MOVABLE_WARNING_SIGN"));

    // Enum-term layer suggestions are broader than execution's AST ownership.
    // Explicit attribute scope exposes both owners; auto discovery must follow
    // normalization and keep feature-root paths when that is how it executes.
    auto automatic = parser.searchStyleFieldsForQuery("SPEED_LIMIT_END", "auto", options);
    CHECK(parser.normalizeSearchQuery("SPEED_LIMIT_END", "auto", options).at("concreteScope") == "feature");
    CHECK(automatic.at("contexts").front().at("attrName") == "");
    auto inventory = parser.searchStyleFieldsForQuery("SPEED_LIMIT_END", "attribute", options);
    std::set<std::pair<std::string, std::string>> fieldOwners;
    for (auto const& field : inventory.at("fields")) {
        for (auto const& index : field.at("contexts")) {
            auto const& context = inventory.at("contexts").at(index.get<size_t>());
            fieldOwners.emplace(field.at("path").get<std::string>(), context.at("attrName").get<std::string>());
        }
    }
    REQUIRE(fieldOwners.contains({"attributeValue.warningSign", "WARNING_SIGN"}));
    REQUIRE(fieldOwners.contains({"attributeValue.movableWarningSign", "MOVABLE_WARNING_SIGN"}));
}

TEST_CASE(
    "Feature search completion proposes portable predicates and contextual enum values",
    "[erdblick.search]")
{
    auto datasource = nlohmann::json{
        {"stringPoolId", "WarningSignCompletionNode"},
        {"mapId", "WarningSignCompletionMap"},
        {"layers", {
            {"Road", warningSignLayerInfoJson()}
        }}
    };

    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({datasource}).dump()));

    auto warningCompletions = parser.completeSearchQuery("WARNING", 7, nlohmann::json{{"limit", 20}});
    auto speedCompletions = parser.completeSearchQuery("SPEED", 5, nlohmann::json{{"limit", 20}});

    auto hasHint = [](NativeJsValue const& completions, std::string const& text, std::string const& hint) {
        for (auto const& completion : completions) {
            if (completion.at("text") == text && completion.at("hint") == hint) {
                return true;
            }
        }
        return false;
    };
    auto hasTextType = [](NativeJsValue const& completions, std::string const& text, std::string const& type) {
        for (auto const& completion : completions) {
            if (completion.at("text") == text && completion.at("type") == type) {
                return true;
            }
        }
        return false;
    };
    auto hasCompletionType = [](NativeJsValue const& completions, std::string const& type) {
        for (auto const& completion : completions) {
            if (completion.value("type", std::string{}) == type) {
                return true;
            }
        }
        return false;
    };

    // Attribute completion keeps the ordinary name; confirmed preparation
    // resolves any ambiguity. Enum suggestions need an actual predicate.
    REQUIRE(hasTextType(warningCompletions, "WARNING_SIGN", "Field"));
    REQUIRE(hasHint(warningCompletions, "WARNING_SIGN", "WARNING_SIGN attribute"));
    REQUIRE_FALSE(hasTextType(warningCompletions, "\"WARNING_SIGN\"", "Constant"));
    auto const speedPredicate =
        "(**.movableWarningSign == \"SPEED_LIMIT_END\") or (**.warningSign == \"SPEED_LIMIT_END\")";
    REQUIRE(hasTextType(speedCompletions, speedPredicate, "Constant"));
    REQUIRE(hasHint(speedCompletions, speedPredicate, "SPEED_LIMIT_END enum value"));
    REQUIRE_FALSE(hasCompletionType(warningCompletions, "Hint"));
    REQUIRE_FALSE(hasCompletionType(speedCompletions, "Hint"));

    // Enter on a fully typed name submits that shorthand for interpretation.
    // The same suggestion for a partial name still needs to be accepted first.
    REQUIRE(std::ranges::none_of(warningCompletions, [](auto const& item) {
        return item.at("isExactMatch").template get<bool>();
    }));
    for (std::string const input : {"WARNING_SIGN", "SPEED_LIMIT_END", "\"SPEED_LIMIT_END\""}) {
        auto completed = parser.completeSearchQuery(
            input, static_cast<int>(input.size()), nlohmann::json{{"limit", 20}});
        CAPTURE(input);
        REQUIRE(std::ranges::any_of(completed, [](auto const& item) {
            return item.at("isExactMatch").template get<bool>();
        }));
    }

    // Inside an authored comparison, the field already determines the meaning.
    // Complete only its value rather than inserting a second whole predicate.
    std::string comparison = "**.warningSign == \"SPEED";
    auto values = parser.completeSearchQuery(
        comparison,
        static_cast<int>(comparison.size()),
        nlohmann::json{{"limit", 20}});
    REQUIRE(hasHint(values, "\"SPEED_LIMIT_END\"", "enum WarningSign"));

    // A feature field and an attribute enum can share their spelling. The
    // keyword fast path must preserve both suggestions without enumerating
    // every attribute root merely to rediscover the enum hidden by Simfil's
    // normal field-precedence rule.
    datasource["layers"]["Road"]["featureModelSchema"]["$defs"]["Feature"]["properties"]
              ["SPEED_LIMIT_END"] = {{"type", "number"}};
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({datasource}).dump()));
    auto collision = parser.completeSearchQuery("SPEED", 5, nlohmann::json{{"limit", 20}});
    REQUIRE(hasTextType(collision, "SPEED_LIMIT_END", "Field"));
    REQUIRE(hasTextType(collision, speedPredicate, "Constant"));
}

TEST_CASE(
    "Search completion uses native array types and attribute overlays without sample nodes",
    "[erdblick.search]")
{
    auto layer = warningSignLayerInfoJson();
    auto& definitions = layer["featureModelSchema"]["$defs"];
    definitions["Feature"]["properties"]["samples"] = {
        {"type", "array"}, {"items", {
            {"type", "object"}, {"properties", {
                {"speedLimit", {{"type", "number"}}},
                {"next", {{"$ref", "#/$defs/Feature"}}}
            }}
        }}
    };
    definitions["WarningSignAttribute"]["properties"]["validity"] = {
        {"type", "array"}, {"items", {{"type", "object"}, {"properties", {
            {"direction", {{"type", "string"}, {"enum", {"POSITIVE", "NEGATIVE"}}}}
        }}}}
    };
    auto source = nlohmann::json{{"stringPoolId", "Completion"}, {"mapId", "Completion"},
        {"layers", {{"Road", layer}}}};
    TileLayerParser parser;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({source}).dump()));
    auto complete = [&](std::string const& query, std::string const& scope, std::string const& expected) {
        auto candidates = parser.completeSearchQuery(query, static_cast<int>(query.size()),
            nlohmann::json{{"scope", scope}, {"limit", 40}, {"timeoutMs", 1000}});
        auto found = std::find_if(candidates.begin(), candidates.end(), [&](auto const& item) {
            return item.at("text") == expected;
        });
        INFO(query);
        INFO(candidates.dump());
        REQUIRE(found != candidates.end());
        auto offset = found->at("range")[0].template get<size_t>();
        auto length = found->at("range")[1].template get<size_t>();
        auto replaced = query;
        replaced.replace(offset, length, expected);
        CHECK(found->at("query") == replaced);
    };
    complete("samples[17].spe", "feature", "speedLimit");
    complete("attributeVa", "auto", "attributeValue");
    complete("warningSi", "auto", "warningSign");
    complete("dir", "auto", "direction");
    complete("samples[-1].spe", "feature", "speedLimit");
    complete("samples[0].next.samples[0].next.samples[0].spe", "feature", "speedLimit");
    complete("$fea", "attribute", "[\"$feature\"]");
    complete("$feature.samples[17].spe", "attribute", "speedLimit");
    complete("$validityC", "attribute", "[\"$validityCount\"]");
    complete("$hasV", "attribute", "[\"$hasValidity\"]");
    complete("validity[17].dir", "attribute", "direction");
    complete("attributeValue.warningSign == SPE", "attribute", "\"SPEED_LIMIT_END\"");

    // Replacing source metadata must invalidate bindings and their private ID namespaces.
    definitions["Feature"]["properties"]["samples"]["items"]["properties"] = {
        {"surfaceType", {{"type", "string"}}}
    };
    source["layers"]["Road"] = layer;
    parser.setDataSourceInfo(SharedUint8Array(nlohmann::json::array({source}).dump()));
    complete("samples[17].sur", "feature", "surfaceType");
    auto stale = parser.completeSearchQuery("samples[17].spe", 15, nlohmann::json{{"scope", "feature"}});
    CHECK(std::none_of(stale.begin(), stale.end(), [](auto const& item) { return item.at("text") == "speedLimit"; }));
}

TEST_CASE("FeatureLayerStyle rejects removed LOD fields", "[erdblick.style]")
{
    auto style = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: RemovedLod
version: 2
rules:
  - type: Road
    geometry: line
    lod: 3
)yaml"));
    REQUIRE_FALSE(style.isValid());
    REQUIRE(reportHasProperty(
        nlohmann::json(style.validationReport()),
        "lod"));
}

TEST_CASE("FeatureLayerStyle validates and defaults stylesheet category", "[erdblick.style]")
{
    auto baseByDefault = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: DefaultCategory
version: 2
rules:
  - geometry: line
    color: white
)yaml"));
    REQUIRE(baseByDefault.isValid());
    REQUIRE(baseByDefault.category() == StyleCategory::Base);

    auto explicitBase = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: ExplicitBaseCategory
category: base
version: 2
rules:
  - geometry: line
    color: white
)yaml"));
    REQUIRE(explicitBase.isValid());
    REQUIRE(explicitBase.category() == StyleCategory::Base);

    auto search = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: SearchCategory
category: search
version: 2
rules:
  - geometry: line
    color: white
)yaml"));
    REQUIRE(search.isValid());
    REQUIRE(search.category() == StyleCategory::Search);

    auto invalid = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: InvalidCategory
category: generated
version: 2
rules:
  - geometry: line
    color: white
)yaml"));
    REQUIRE_FALSE(invalid.isValid());
    REQUIRE(reportHasProperty(
        nlohmann::json(invalid.validationReport()),
        "category"));

    auto nonScalar = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: NonScalarCategory
category: [search]
version: 2
rules:
  - geometry: line
    color: white
)yaml"));
    REQUIRE_FALSE(nonScalar.isValid());
    REQUIRE(reportHasProperty(
        nlohmann::json(nonScalar.validationReport()),
        "category"));
}

TEST_CASE("FeatureLayerStyle parses and validates label opacity", "[erdblick.style]")
{
    auto valid = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: LabelOpacity
version: 2
rules:
  - geometry: point
    label-text: label
    label-opacity: 0.35
)yaml"));
    REQUIRE(valid.isValid());
    REQUIRE(valid.rules().size() == 1);
    REQUIRE(std::abs(valid.rules().front().labelOpacity() - 0.35f) < 1e-6f);

    auto invalid = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: InvalidLabelOpacity
version: 2
rules:
  - geometry: point
    label-text: label
    label-opacity: 2
)yaml"));
    REQUIRE_FALSE(invalid.isValid());
    REQUIRE(reportHasProperty(
        nlohmann::json(invalid.validationReport()),
        "label-opacity"));
}

TEST_CASE("FeatureLayerStyle maps label fields directly to Deck TextLayer", "[erdblick.style]")
{
    auto style = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: DeckLabels
version: 2
rules:
  - geometry: point
    label-text: Deck
    label-font-family: Noto Sans
    label-font-weight: 700
    label-size: 18
    label-size-scale: 1.5
    label-size-units: meters
    label-size-min-pixels: 7
    label-size-max-pixels: 80
    label-angle: 12
    label-outline-width: 0.15
    label-background: true
    label-background-color: "#112233"
    label-border-color: "#556677"
    label-border-width: 3
    label-background-padding: [1, 2, 3, 4]
    label-background-border-radius: [4, 3, 2, 1]
    label-text-anchor: start
    label-pixel-offset: [0, -24]
    label-alignment-baseline: bottom
    label-line-height: 1.25
    label-word-break: break-all
    label-max-width: 14
)yaml"));
    INFO(nlohmann::json(style.validationReport()).dump(2));
    REQUIRE(style.isValid());
    REQUIRE(style.rules().size() == 1U);
    auto const& rule = style.rules().front();
    CHECK(rule.labelFontFamily() == "Noto Sans");
    CHECK(rule.labelFontWeight() == 700U);
    CHECK(rule.labelSize() == 18.0F);
    CHECK(rule.labelSizeScale() == 1.5F);
    CHECK(rule.labelSizeUnit() == FeatureStyleRule::LabelSizeUnit::Meter);
    CHECK(rule.labelSizeMinPixels() == 7.0F);
    CHECK(rule.labelSizeMaxPixels() == 80.0F);
    CHECK(rule.labelAngle() == 12.0F);
    CHECK(rule.labelOutlineWidth() == 0.15F);
    CHECK(rule.labelBackground());
    CHECK(rule.labelBorderWidth() == 3.0F);
    auto const expectedPadding = std::array<float, 4>{1, 2, 3, 4};
    auto const expectedRadii = std::array<float, 4>{4, 3, 2, 1};
    CHECK(rule.labelBackgroundPadding() == expectedPadding);
    CHECK(rule.labelBackgroundBorderRadius() == expectedRadii);
    CHECK(rule.labelTextAnchor() == FeatureStyleRule::LabelTextAnchor::Start);
    auto const expectedOffset = std::pair{0.0F, -24.0F};
    CHECK(rule.labelPixelOffset() == expectedOffset);
    CHECK(rule.labelAlignmentBaseline() ==
        FeatureStyleRule::LabelAlignmentBaseline::Bottom);
    CHECK(rule.labelLineHeight() == 1.25F);
    CHECK(rule.labelWordBreak() == FeatureStyleRule::LabelWordBreak::BreakAll);
    CHECK(rule.labelMaxWidth() == 14.0F);
}

TEST_CASE("FeatureLayerStyle rejects removed Cesium label fields", "[erdblick.style]")
{
    for (auto const property : {
             "label-font",
             "label-horizontal-origin",
             "label-vertical-origin",
             "label-style",
             "label-scale",
             "label-eye-offset",
             "label-height-reference"})
    {
        DYNAMIC_SECTION(property) {
            auto const source = std::string(R"yaml(
name: RemovedLabelField
version: 2
rules:
  - geometry: point
    label-text: label
    )yaml") + property + ": 1\n";
            auto style = FeatureLayerStyle(SharedUint8Array(source));
            REQUIRE_FALSE(style.isValid());
            REQUIRE(reportHasProperty(
                nlohmann::json(style.validationReport()),
                property));
        }
    }
}

TEST_CASE("Bundled styles pass native style validation", "[erdblick.style]")
{
    // CMake supplies the fixture location independently of the test file's depth.
    auto const configDirectory = std::filesystem::path(ERDBLICK_TEST_STYLES_DIRECTORY).parent_path();
    // Validate the configured bundle, not unrelated ignored local style files.
    std::ifstream configInput(configDirectory / "config.json");
    REQUIRE(configInput.good());
    auto const config = nlohmann::json::parse(configInput);
    auto const& styles = config.at("styles");
    REQUIRE_FALSE(styles.empty());
    for (auto const& entry : styles)
    {
        auto const path = configDirectory / "styles" / entry.at("url").get<std::string>();
        DYNAMIC_SECTION(
            path.filename().string())
        {
            std::ifstream input(
                path,
                std::ios::binary);
            REQUIRE(input.good());
            std::string source{
                std::istreambuf_iterator<char>(
                    input),
                std::istreambuf_iterator<char>()};
            auto style = FeatureLayerStyle(
                SharedUint8Array(source));
            auto const report = nlohmann::json(style.validationReport());
            INFO(report.dump(2));
            REQUIRE(style.isValid());
            REQUIRE(report.at("valid") == true);
            REQUIRE(report.at("skippedRuleCount") == 0);
        }
    }
}

TEST_CASE("FeatureStyleRuleOffsetIncrementParsing", "[erdblick.style]")
{
    auto yaml = YAML::Load(R"(
type: Road
geometry: [line]
offset: [1.0, 2.0, 3.0]
offset-increment: [4.0, 5.0, 6.0]
)");
    FeatureStyleRule rule(yaml, 0);
    REQUIRE(rule.offset() == glm::dvec3(1.0, 2.0, 3.0));
    REQUIRE(rule.offsetIncrement() == glm::dvec3(4.0, 5.0, 6.0));
}

TEST_CASE("FeatureStyleRule relation stubs and label collision parsing", "[erdblick.style]")
{
    FeatureStyleRule rule(YAML::Load(R"yaml(
type: LaneConnector
geometry: line
relation-line-geometry: connection-stubs
label-collision: true
label-collision-priority: 23
)yaml"), 0);

    REQUIRE(rule.relationLineGeometry() ==
        FeatureStyleRule::RelationLineGeometry::ConnectionStubs);
    REQUIRE(rule.labelCollision());
    REQUIRE(rule.labelCollisionPriority() == 23);
}

TEST_CASE("FeatureStyleRuleZIndexExpressionFallback", "[erdblick.style]")
{
    auto rule = FeatureStyleRule(YAML::Load(R"yaml(
type: Road
geometry: line
z-index: 7
z-index-expression: drawOrder
)yaml"), 0);
    auto issues = 0;
    auto eval = BoundEvalFun{
        [](std::string const&) { return simfil::Value(int64_t{42}); },
        [&](auto const&, auto const&, auto const&, auto) { ++issues; }
    };
    REQUIRE(rule.zIndex(eval) == 42.0f);

    eval.eval_ = [](std::string const&) {
        return simfil::Value(65535.0001);
    };
    REQUIRE(rule.zIndex(eval) == 65535.0001);

    eval.eval_ = [](std::string const&) {
        return simfil::Value(simfil::ValueType::Undef);
    };
    REQUIRE(rule.zIndex(eval) == 7.0f);
    REQUIRE(issues == 0);

    eval.eval_ = [](std::string const&) {
        return simfil::Value(std::string{"front"});
    };
    REQUIRE(rule.zIndex(eval) == 7.0f);
    REQUIRE(issues == 1);

    auto expressionOnlyRule = FeatureStyleRule(YAML::Load(R"yaml(
type: Road
geometry: line
z-index-expression: drawOrder
)yaml"), 0);
    eval.eval_ = [](std::string const&) {
        return simfil::Value(simfil::ValueType::Undef);
    };
    REQUIRE_FALSE(expressionOnlyRule.zIndex(eval));
    REQUIRE(issues == 1);

    eval.eval_ = [](std::string const&) {
        return simfil::Value(std::string{"front"});
    };
    REQUIRE_FALSE(expressionOnlyRule.zIndex(eval));
    REQUIRE(issues == 2);
}

TEST_CASE("FeatureStyleRulePolygonHeightExpressionFallback", "[erdblick.style]")
{
    auto rule = FeatureStyleRule(YAML::Load(R"yaml(
type: Building
geometry: polygon
surface-shading: true
polygon-height: 3
polygon-height-expression: height
)yaml"), 0);
    REQUIRE(rule.surfaceShading());
    auto issues = 0;
    auto eval = BoundEvalFun{
        [](std::string const&) { return simfil::Value(int64_t{42}); },
        [&](auto const&, auto const&, auto const&, auto) { ++issues; }
    };
    REQUIRE(rule.polygonHeight(eval) == 42.0);

    eval.eval_ = [](std::string const&) {
        return simfil::Value(simfil::ValueType::Undef);
    };
    REQUIRE(rule.polygonHeight(eval) == 3.0);
    REQUIRE(issues == 0);

    eval.eval_ = [](std::string const&) {
        return simfil::Value(-1.0);
    };
    REQUIRE(rule.polygonHeight(eval) == 3.0);
    REQUIRE(issues == 1);

    eval.eval_ = [](std::string const&) {
        return simfil::Value(std::string{"tall"});
    };
    REQUIRE(rule.polygonHeight(eval) == 3.0);
    REQUIRE(issues == 2);
}

TEST_CASE("FeatureStyleRuleLateralOffsetUnitAliases", "[erdblick.style]")
{
    for (auto const& alias : {"pixel", "pixels", "px"}) {
        auto rule = FeatureStyleRule(YAML::Load(
            "type: Way\ngeometry: [line]\nlateral-offset-unit: " +
            std::string(alias) + "\ndash-unit: " +
            std::string(alias)), 0);
        REQUIRE(rule.lateralOffsetUnit() ==
            FeatureStyleRule::LateralOffsetUnit::Pixel);
        REQUIRE(rule.dashUnit() == FeatureStyleRule::LengthUnit::Pixel);
    }
    for (auto const& alias : {"meter", "meters", "m"}) {
        auto rule = FeatureStyleRule(YAML::Load(
            "type: Way\ngeometry: [line]\nlateral-offset-unit: " +
            std::string(alias) + "\ndash-unit: " +
            std::string(alias)), 0);
        REQUIRE(rule.lateralOffsetUnit() ==
            FeatureStyleRule::LateralOffsetUnit::Meter);
        REQUIRE(rule.dashUnit() == FeatureStyleRule::LengthUnit::Meter);
    }
}

TEST_CASE("FeatureStyleRuleDashLengths", "[erdblick.style]")
{
    auto const defaults = FeatureStyleRule(YAML::Load(R"yaml(
type: Way
geometry: line
dashed: true
dash-length: 2.5
)yaml"), 0);
    REQUIRE(defaults.dashLength() == 2.5F);
    REQUIRE(defaults.dashGap() == 2.5F);
    REQUIRE(defaults.dashUnit() == FeatureStyleRule::LengthUnit::Pixel);

    auto const explicitGap = FeatureStyleRule(YAML::Load(R"yaml(
type: Way
geometry: line
dashed: true
dash-length: 3.25
dash-gap: 7.5
dash-unit: meter
)yaml"), 0);
    REQUIRE(explicitGap.dashLength() == 3.25F);
    REQUIRE(explicitGap.dashGap() == 7.5F);
    REQUIRE(explicitGap.dashUnit() == FeatureStyleRule::LengthUnit::Meter);
}

TEST_CASE("FeatureStyleRuleGlowParsing", "[erdblick.style]")
{
    auto rule = FeatureStyleRule(YAML::Load(R"yaml(
type: Way
geometry: line
glow: {color: "#102030", radius: 5, opacity: 0.25}
)yaml"), 0);
    REQUIRE(rule.glow().has_value());
    REQUIRE(rule.glow()->radius == 5.0f);
    REQUIRE(rule.glow()->opacity == 0.25f);
    REQUIRE(std::abs(rule.glow()->color.r - 16.0f / 255.0f) < 1.0e-6f);
    REQUIRE(std::abs(rule.glow()->color.g - 32.0f / 255.0f) < 1.0e-6f);
    REQUIRE(std::abs(rule.glow()->color.b - 48.0f / 255.0f) < 1.0e-6f);
}

TEST_CASE("FeatureLayerStyle resolves constrained interaction effects", "[erdblick.style]")
{
    auto style = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: InteractionEffects
version: 2
options:
  - id: selectionColor
    label: Selection color
    type: string
    default: yellow
interaction-effects:
  hover:
    tint: "#102030"
    tint-mix: 0.6
    opacity: 0.75
    edge-width: 2
    halo: {color: black, radius: 5, opacity: 0.4}
    stripe:
      color: cyan
      spacing: 10
      width: 1.5
      opacity: 0.08
      angle: 30
      offset: 2
      softness: 0.5
  selection:
    tint: {option: selectionColor}
rules:
  - type: Way
    geometry: line
)yaml"));
    REQUIRE(style.isValid());
    REQUIRE(style.supportsInteractionEffect(
        FeatureStyleRule::HoverHighlight));
    REQUIRE(style.supportsInteractionEffect(
        FeatureStyleRule::SelectionHighlight));
    REQUIRE_FALSE(style.supportsInteractionEffect(
        FeatureStyleRule::NoHighlight));

    auto hover = nlohmann::json(style.interactionEffect(
        FeatureStyleRule::HoverHighlight,
        nlohmann::json::object()));
    REQUIRE(hover["tint"] == nlohmann::json::array({16, 32, 48, 255}));
    REQUIRE(hover["tintMix"] == 0.6f);
    REQUIRE(hover["opacity"] == 0.75f);
    REQUIRE(hover["edgeWidth"] == 2.0f);
    REQUIRE(hover["haloColor"] ==
        nlohmann::json::array({0, 0, 0, 255}));
    REQUIRE(hover["haloRadius"] == 5.0f);
    REQUIRE(hover["haloOpacity"] == 0.4f);
    REQUIRE(hover["stripeSpacing"] == 10.0f);
    REQUIRE(hover["stripeWidth"] == 1.5f);
    REQUIRE(hover["stripeOpacity"] == 0.08f);
    REQUIRE(hover["stripeAngle"] == 30.0f);
    REQUIRE(hover["stripeOffset"] == 2.0f);
    REQUIRE(hover["stripeSoftness"] == 0.5f);
    REQUIRE(hover["stripeColor"] ==
        nlohmann::json::array({0, 255, 255, 255}));

    auto selection = nlohmann::json(style.interactionEffect(
        FeatureStyleRule::SelectionHighlight,
        nlohmann::json{{"selectionColor", "#abcdef"}}));
    REQUIRE(selection["tint"] ==
        nlohmann::json::array({171, 205, 239, 255}));
}

TEST_CASE("FeatureStyleRuleAllOfParsing", "[erdblick.style]")
{
    auto yaml = YAML::Load(R"(
type: Way
geometry: [line]
all-of:
  - color: red
  - dashed: true
)");
    FeatureStyleRule rule(yaml, 0);
    REQUIRE(rule.branchMode() == FeatureStyleRule::BranchMode::AllOf);
    REQUIRE(rule.subRules().size() == 2);
    REQUIRE(rule.subRules()[0].supports(mapget::GeomType::Line));
    REQUIRE(rule.subRules()[1].supports(mapget::GeomType::Line));
    REQUIRE(rule.effectiveGeometryTypesMask() == rule.geometryTypesMask());
}

TEST_CASE("FeatureStyleRuleLateralOffsetParsing", "[erdblick.style]")
{
    auto yaml = YAML::Load(R"(
type: Way
geometry: [line]
lateral-offset: 2.0
vertical-offset: 3.0
)");
    FeatureStyleRule rule(yaml, 0);
    REQUIRE(rule.offset() == glm::dvec3(2.0, 0.0, 3.0));
}

TEST_CASE("A leaf can replace either kind of inherited drawing expression with a literal", "[erdblick.style]")
{
    FeatureStyleRule rule(YAML::Load(R"(
geometry: line
width-expression: lineWidth
arrow-expression: travelDirection
label-text-expression: roadName
all-of:
  - width: 3
    arrow: none
    label-text: local road
  - width: 2
    width-expression: alternateWidth
)"), 0);
    auto const& literal = rule.subRules().at(0);
    CHECK(literal.expressionUses().empty());
    CHECK(literal.width() == 3.F);
    CHECK(literal.arrow({}, FeatureStyleRule::ForwardArrow) == FeatureStyleRule::NoArrow);
    CHECK(literal.labelText({}) == "local road");

    auto const& inherited = rule.subRules().at(1);
    auto projected = inherited;
    BoundEvalFun resolve;
    resolve.eval_ = [](std::string const& expression) {
        if (expression == "alternateWidth")
            return simfil::Value::make(int64_t{7});
        if (expression == "travelDirection")
            return simfil::Value::make(std::string("backward"));
        return simfil::Value::make(std::string("Main Street"));
    };
    inherited.resolveDrawingProperties(resolve, projected);
    CHECK(projected.width() == 7.F);
    CHECK(projected.arrow(resolve) == FeatureStyleRule::BackwardArrow);
    CHECK(projected.labelText(resolve) == "Main Street");
    inherited.resolveDrawingProperties({}, projected);
    CHECK(projected.width() == 2.F);
}

TEST_CASE("FeatureStyleRuleOffsetOverridesLateralOffset", "[erdblick.style]")
{
    auto yaml = YAML::Load(R"(
type: Way
geometry: [line]
lateral-offset: 2.0
offset: [4.0, 5.0, 6.0]
)");
    FeatureStyleRule rule(yaml, 0);
    REQUIRE(rule.offset() == glm::dvec3(4.0, 5.0, 6.0));
}

TEST_CASE("FeatureStyleRuleAllOfMatching", "[erdblick.style]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42.0, 11.0, 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto yaml = YAML::Load(R"(
type: Way
geometry: [line]
all-of:
  - filter: A
    width: 1
  - filter: B
    dashed: true
)");
    FeatureStyleRule rule(yaml, 0);
    FeatureStyleRule::MatchContext context{
        .featureType = feature->typeId(),
    };

    std::vector<FeatureStyleRule const*> matches;
    auto evalFun = booleanEvalFun({{"A", true}, {"B", false}});
    REQUIRE(rule.forEachMatchingRule(context, evalFun, [&](auto const& matchingRule) {
        matches.push_back(&matchingRule);
    }));
    REQUIRE(matches.size() == 1);
    REQUIRE(matches[0]->width() == 1.0f);

    matches.clear();
    evalFun = booleanEvalFun({{"A", true}, {"B", true}});
    REQUIRE(rule.forEachMatchingRule(context, evalFun, [&](auto const& matchingRule) {
        matches.push_back(&matchingRule);
    }));
    REQUIRE(matches.size() == 2);
    REQUIRE(matches[1]->isDashed());
}

TEST_CASE("FeatureStyleRulePreservesLiteralAndRegexTypeMatching", "[erdblick.style]")
{
    FeatureStyleRule literal(YAML::Load(R"(
type: Road
geometry: [line]
)"), 0);
    REQUIRE(literal.maybeMatchesType("Road"));
    REQUIRE_FALSE(literal.maybeMatchesType("RoadSurface"));

    FeatureStyleRule alternatives(YAML::Load(R"(
type: Road|Lane
geometry: [line]
)"), 0);
    REQUIRE(alternatives.maybeMatchesType("Road"));
    REQUIRE(alternatives.maybeMatchesType("Lane"));
    REQUIRE_FALSE(alternatives.maybeMatchesType("RoadSurface"));

    FeatureStyleRule wildcard(YAML::Load(R"(
type: Road.*
geometry: [line]
)"), 0);
    REQUIRE(wildcard.maybeMatchesType("Road"));
    REQUIRE(wildcard.maybeMatchesType("RoadSurface"));
    REQUIRE_FALSE(wildcard.maybeMatchesType("Lane"));
}

TEST_CASE("FeatureStyleRuleNestedBranchesMatchInOrder", "[erdblick.style]")
{
    auto tile = makeLineTestTile(mapget::TileId::fromWgs84(42.0, 11.0, 13));
    auto feature = tile->find("Way.1");
    REQUIRE(feature);

    auto yaml = YAML::Load(R"(
type: Way
geometry: [line]
first-of:
  - filter: A
    all-of:
      - width: 1
      - width: 2
  - filter: B
    width: 3
)");
    FeatureStyleRule rule(yaml, 0);
    FeatureStyleRule::MatchContext context{
        .featureType = feature->typeId(),
    };
    std::vector<float> widths;
    auto evalFun = booleanEvalFun({{"A", true}, {"B", true}});
    REQUIRE(rule.forEachMatchingRule(context, evalFun, [&](auto const& matchingRule) {
        widths.push_back(matchingRule.width());
    }));
    auto const expectedWidths = std::vector<float>{1.0f, 2.0f};
    REQUIRE(widths == expectedWidths);

    uint32_t renderIndex = 0;
    rule.assignRenderRuleIndices(renderIndex);
    std::vector<uint32_t> renderIndices;
    rule.forEachConcreteRule([&](auto const& concreteRule) {
        renderIndices.push_back(concreteRule.renderIndex());
    });
    auto const expectedRenderIndices = std::vector<uint32_t>{0, 1, 2};
    REQUIRE(renderIndices == expectedRenderIndices);
}

TEST_CASE("FeatureLayerStyleValidatesAllOfAndOffsetAliases", "[erdblick.style]")
{
    auto valid = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: "AllOfValidation"
version: 2
rules:
  - type: Way
    geometry: [line]
    lateral-offset: 1
    offset-type: miter
    all-of:
      - color: red
)yaml"));
    REQUIRE(valid.isValid());

    auto badAllOf = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: "BadAllOf"
version: 2
rules:
  - type: Way
    all-of: {}
)yaml"));
    REQUIRE_FALSE(badAllOf.isValid());
    REQUIRE(reportHasProperty(nlohmann::json(badAllOf.validationReport()), "all-of"));

    auto mixedBranches = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: "MixedBranches"
version: 2
rules:
  - type: Way
    first-of:
      - color: red
    all-of:
      - color: blue
)yaml"));
    REQUIRE_FALSE(mixedBranches.isValid());
    REQUIRE(reportHasProperty(nlohmann::json(mixedBranches.validationReport()), "all-of"));

    auto badOffsetType = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: "BadOffsetType"
version: 2
rules:
  - type: Way
    geometry: [line]
    offset-type: screen
)yaml"));
    REQUIRE_FALSE(badOffsetType.isValid());
    REQUIRE(reportHasProperty(nlohmann::json(badOffsetType.validationReport()), "offset-type"));

    auto badLateralOffset = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: "BadLateralOffset"
version: 2
rules:
  - type: Way
    geometry: [line]
    lateral-offset: [1]
)yaml"));
    REQUIRE_FALSE(badLateralOffset.isValid());
    REQUIRE(reportHasProperty(nlohmann::json(badLateralOffset.validationReport()), "lateral-offset"));
}

TEST_CASE("FeatureLayerStyleSkipsUnsafeOptionIdentifiers", "[erdblick.style]")
{
    auto style = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: "OptionIdentifierValidation"
version: 2
options:
  - label: Valid
    id: showValid
    type: bool
    default: true
  - label: Unsafe
    id: "show~unsafe"
    type: bool
    default: true
  - label: Duplicate
    id: showValid
    type: bool
    default: false
rules:
  - type: Way
    geometry: [line]
)yaml"));

    REQUIRE(style.isValid());
    REQUIRE(style.options().size() == 1);
    REQUIRE(style.options().front().id_ == "showValid");
    auto report = nlohmann::json(style.validationReport());
    REQUIRE(reportHasProperty(report, "id"));
    REQUIRE(report["issues"].size() == 2);
}

TEST_CASE("FeatureLayerStyleParsesOnlyLocalEditableBooleanPresets", "[erdblick.style]")
{
    auto style = FeatureLayerStyle(SharedUint8Array(R"yaml(
name: "LayerPresetValidation"
version: 2
layer: "RoadLayer"
options:
  - label: Labels
    id: showLabels
    type: bool
    default: true
  - label: Tint
    id: tint
    type: color
    default: "#ffffff"
  - label: Internal
    id: internalFlag
    type: bool
    default: false
    internal: true
presets:
  - id: compact
    name: Compact
    values:
      - optionId: showLabels
        value: false
  - id: cross-style
    name: Cross style
    values:
      - optionId: otherStyleOption
        value: true
  - id: color-value
    name: Color value
    values:
      - optionId: tint
        value: true
  - id: internal-value
    name: Internal value
    values:
      - optionId: internalFlag
        value: true
  - id: compact
    name: Duplicate id
    values:
      - optionId: showLabels
        value: true
  - id: duplicate-name
    name: Compact
    values:
      - optionId: showLabels
        value: true
rules:
  - type: Way
    geometry: [line]
)yaml"));

    REQUIRE(style.isValid());
    REQUIRE(style.hasLayerAffinity("RoadLayer"));
    REQUIRE_FALSE(style.hasLayerAffinity("LaneLayer"));
    REQUIRE(style.presets().size() == 1);
    REQUIRE(style.presets().front().id_ == "compact");
    REQUIRE(style.presets().front().name_ == "Compact");
    REQUIRE(style.presets().front().values_.size() == 1);
    REQUIRE(style.presets().front().values_.front().optionId_ == "showLabels");
    REQUIRE_FALSE(style.presets().front().values_.front().value_);

    auto report = nlohmann::json(style.validationReport());
    REQUIRE(report["valid"].get<bool>());
    REQUIRE(report["issues"].size() == 5);
    REQUIRE(std::ranges::all_of(report["issues"], [](auto const& issue) {
        return issue["severity"] == "warning" && issue["impact"] == "preset-skipped";
    }));
}

TEST_CASE(
    "FeatureStyleRule labels preserve explicit values and fall back for missing results",
    "[erdblick.style]")
{
    FeatureStyleRule rule(
        YAML::Load(R"yaml(
geometry: line
label-text: unavailable
label-text-expression: _.id
)yaml"),
        0);
    FeatureStyleRule noFallback(
        YAML::Load(R"yaml(
geometry: line
label-text-expression: _.id
)yaml"),
        0);
    auto eval = BoundEvalFun{
        [](std::string const&)
        {
            return simfil::Value::undef();
        }};
    REQUIRE(rule.labelText(eval) == "unavailable");
    REQUIRE(noFallback.labelText(eval).empty());
    eval.eval_ = [](std::string const&)
    {
        return simfil::Value::null();
    };
    REQUIRE(rule.labelText(eval) == "unavailable");
    REQUIRE(noFallback.labelText(eval).empty());
    eval.eval_ = [](std::string const&)
    {
        return simfil::Value(int64_t{0});
    };
    REQUIRE(rule.labelText(eval) == "0");
    eval.eval_ = [](std::string const&)
    {
        return simfil::Value(false);
    };
    REQUIRE(rule.labelText(eval) == "false");
    eval.eval_ = [](std::string const&)
    {
        return simfil::Value(std::string{"undefined"});
    };
    REQUIRE(rule.labelText(eval) == "undefined");
}

TEST_CASE("Feature framing radius compares WGS84 points in metres", "[geometry]")
{
    mapget::SelfContainedGeometry geometry{
        {{11.0, 48.0, 0.0}, {11.02, 48.0, 0.0}, {11.01, 48.0, 100.0}},
        {},
        mapget::GeomType::Points};
    auto const center = geometryCenter(geometry);
    auto const endpoint = boundingRadiusEndPoint(geometry);
    CHECK(endpoint.z == 0.0);
    auto const radius =
        glm::distance(wgsToCartesian<glm::dvec3>(center), wgsToCartesian<glm::dvec3>(endpoint));
    CHECK(radius > 700.0);
    for (auto const& point : geometry.points_) {
        CHECK(
            glm::distance(wgsToCartesian<glm::dvec3>(center), wgsToCartesian<glm::dvec3>(point)) <=
            radius + 1e-6);
    }
}
