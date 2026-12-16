#include "layer.h"
#include "style-filter-plan.h"
#include "mapget/model/pointcloud-geometry.h"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <iostream>
#include <limits>
#include <sstream>
#include <string_view>
#include <unordered_map>
#include <utility>
#include <variant>
#include <vector>
#include "geo/point-conversion.h"
#include "geometry.h"
#include "inspection.h"
#include "mapget/log.h"
#include "mapget/model/feature.h"
#include "mapget/model/point.h"

namespace
{

/** Recover the source descriptor ordinal from a stable relation identity. */
std::optional<uint32_t> relationIndexForSource(
    std::string_view relationId,
    std::string_view sourceFeatureId)
{
    auto const marker =
        std::string(":") +
        std::string(sourceFeatureId) +
        "#";
    auto const markerPosition =
        relationId.find(marker);
    if (markerPosition == std::string_view::npos) {
        return std::nullopt;
    }
    auto const begin =
        relationId.data() +
        markerPosition +
        marker.size();
    auto const end = relationId.data() +
        relationId.size();
    uint32_t ordinal = 0;
    auto const parsed =
        std::from_chars(begin, end, ordinal);
    if (parsed.ec != std::errc{} ||
        parsed.ptr == begin)
    {
        return std::nullopt;
    }
    return ordinal;
}

/**
 * Convert nlohmann JSON into JsValue for embind-facing APIs. Integers outside
 * JS's exact number range become decimal strings so feature identities and raw
 * values do not lose bits.
 */
auto jsonToJsValue(nlohmann::json const& json) -> erdblick::JsValue
{
    using erdblick::JsValue;
    if (json.is_null()) {
        return JsValue();
    }
    if (json.is_boolean()) {
        return JsValue(json.get<bool>());
    }
    if (json.is_number_unsigned()) {
        auto raw = json.get<uint64_t>();
        return raw > 9007199254740991ULL ?
            JsValue(std::to_string(raw)) :
            JsValue(static_cast<double>(raw));
    }
    if (json.is_number_integer()) {
        auto raw = json.get<int64_t>();
        return raw < -9007199254740991LL || raw > 9007199254740991LL ?
            JsValue(std::to_string(raw)) :
            JsValue(static_cast<double>(raw));
    }
    if (json.is_number_float()) {
        return JsValue(json.get<double>());
    }
    if (json.is_string()) {
        return JsValue(json.get<std::string>());
    }
    if (json.is_array()) {
        auto result = JsValue::List();
        for (auto const& item : json) {
            result.push(jsonToJsValue(item));
        }
        return result;
    }
    if (json.is_object()) {
        auto result = JsValue::Dict();
        for (auto const& [key, value] : json.items()) {
            result.set(key, jsonToJsValue(value));
        }
        return result;
    }
    return JsValue();
}

/**
 * Pick a representative WGS84 center for one copied subset geometry collection.
 * Uses the first geometry with a usable center, not a collection centroid.
 */
auto subsetGeometryCenter(
    mapget::model_ptr<mapget::GeometryCollection> const& collection)
    -> std::optional<mapget::Point>
{
    if (!collection) {
        return std::nullopt;
    }
    std::optional<mapget::Point> result;
    collection->forEachGeometry(
        [&](mapget::model_ptr<mapget::Geometry> const& geometry) {
            if (!geometry) {
                return true;
            }
            switch (geometry->geomType()) {
            case mapget::GeomType::AABB: {
                auto const origin = geometry->aabbOrigin();
                auto const size = geometry->aabbSize();
                result = mapget::Point{
                    origin.x + size.x * 0.5,
                    origin.y + size.y * 0.5,
                    origin.z + size.z * 0.5};
                break;
            }
            case mapget::GeomType::GltfNodeIndex: {
                auto const origin = geometry->gltfNodeAabbOrigin();
                auto const size = geometry->gltfNodeAabbSize();
                result = mapget::Point{
                    origin.x + size.x * 0.5,
                    origin.y + size.y * 0.5,
                    origin.z + size.z * 0.5};
                break;
            }
            default: {
                auto selfContained = geometry->toSelfContained();
                if (!selfContained.points_.empty()) {
                    result = erdblick::geometryCenter(selfContained);
                }
                break;
            }
            }
            return !result.has_value();
        });
    return result;
}

/** Preserve nested result values, including native undefined, across the WASM boundary. */
auto projectedValue(simfil::ModelNode const& node, simfil::StringPool const& strings)
    -> erdblick::JsValue
{
    using erdblick::JsValue;
    if (node.type() == simfil::ValueType::Undef) {
        return JsValue::Undefined();
    }
    if (node.type() == simfil::ValueType::Object) {
        auto result = JsValue::Dict();
        for (auto const& [field, value] : node.fields()) {
            if (auto key = strings.resolve(field); key && value) {
                result.set(std::string(*key), projectedValue(*value, strings));
            }
        }
        return result;
    }
    if (node.type() == simfil::ValueType::Array) {
        auto result = JsValue::List();
        for (auto const& value : node) {
            result.push(value ? projectedValue(*value, strings) : JsValue::Undefined());
        }
        return result;
    }
    return jsonToJsValue(node.toJson());
}

/** Accumulate compact diagnostics for one projected value stream. */
struct ValueSummary
{
    // This is derived aggregate metadata. Individual values retain provenance
    // in the native model pool; there is no parallel per-result schema table.
    simfil::SchemaType schemaType;
    uint64_t count = 0;
    uint64_t missing = 0;
    uint64_t nulls = 0;
    uint64_t booleans = 0;
    uint64_t integers = 0;
    uint64_t numbers = 0;
    uint64_t strings = 0;
    uint64_t objects = 0;
    uint64_t lists = 0;
    uint64_t blobs = 0;
    uint64_t bitmasks = 0;
    uint64_t unknown = 0;
    uint64_t specials = 0;
    uint64_t numericCount = 0;
    bool ordinaryNumericIncomplete = false;
    uint64_t histogramDropped = 0;
    bool distinctLimitReached = false;
    double numericMin = std::numeric_limits<double>::infinity();
    double numericMax = -std::numeric_limits<double>::infinity();
    double numericSum = 0.0;
    std::unordered_map<std::string, uint64_t> histogram;
};

void addNumeric(ValueSummary& summary, double value)
{
    ++summary.numericCount;
    summary.numericSum += value;
    summary.numericMin = std::min(summary.numericMin, value);
    summary.numericMax = std::max(summary.numericMax, value);
}

/**
 * Admit the first distinct keys up to the cap, while continuing to count admitted
 * keys afterward. Dropped observations are reported separately; this is not a
 * streaming top-K algorithm.
 */
void addHistogram(
    ValueSummary& summary,
    std::string value,
    uint32_t distinctLimit)
{
    if (auto existing = summary.histogram.find(value);
        existing != summary.histogram.end())
    {
        ++existing->second;
        return;
    }
    if (summary.histogram.size() >= distinctLimit) {
        ++summary.histogramDropped;
        summary.distinctLimitReached = true;
        return;
    }
    summary.histogram.emplace(std::move(value), 1);
}

std::string numericHistogramValue(double value)
{
    if (std::isfinite(value) &&
        std::floor(value) == value &&
        value >= static_cast<double>(
            std::numeric_limits<int64_t>::min()) &&
        value <= static_cast<double>(
            std::numeric_limits<int64_t>::max()))
    {
        return std::to_string(static_cast<int64_t>(value));
    }
    auto stream = std::ostringstream();
    stream.precision(12);
    stream << value;
    return stream.str();
}

/** Group by the value's actual type before aggregating its raw representation. */
void summarizeNode(
    std::vector<ValueSummary>& groups,
    simfil::ModelNode::Ptr const& node,
    uint32_t distinctLimit)
{
    auto value = node ? simfil::Value::field(*node) : simfil::Value::undef();
    auto schemaType = value.schemaType();
    auto group = std::ranges::find_if(
        groups,
        [&](auto const& candidate) { return candidate.schemaType == schemaType; });
    if (group == groups.end()) {
        groups.emplace_back();
        group = std::prev(groups.end());
        group->schemaType = schemaType;
    }
    auto& summary = *group;
    ++summary.count;
    if (!node) {
        ++summary.missing;
        return;
    }
    bool special = false;
    if (schemaType) {
        schemaType.forEachNamedValue(
            [&](simfil::SchemaType::NamedValue const& named)
            {
                if (named.role != simfil::SchemaType::NamedValue::Role::Special || named.removed)
                    return;
                special |= std::visit(
                    [&](auto const& raw)
                    {
                        using T = std::decay_t<decltype(raw)>;
                        if constexpr (std::is_same_v<T, int64_t> || std::is_same_v<T, uint64_t>) {
                            return value.type == simfil::ValueType::Int &&
                                std::cmp_equal(value.as<simfil::ValueType::Int>(), raw);
                        }
                        else if constexpr (std::is_same_v<T, double>) {
                            return value.type == simfil::ValueType::Float &&
                                value.as<simfil::ValueType::Float>() == raw;
                        }
                        return false;
                    },
                    named.value);
            });
    }
    if (special)
        ++summary.specials;
    auto addOrdinaryNumeric = [&](auto raw)
    {
        if (special)
            return;
        if (schemaType) {
            if (auto numeric = schemaType.numericDomain();
                numeric && !numeric->ordinaryRanges.empty()) {
                bool ordinary = std::ranges::any_of(
                    numeric->ordinaryRanges,
                    [&](auto const& range)
                    {
                        const auto lessEqual = [](auto a, auto b) {
                            if constexpr (std::is_integral_v<decltype(a)> && std::is_integral_v<decltype(b)>)
                                return std::cmp_less_equal(a, b);
                            else
                                return static_cast<long double>(a) <= static_cast<long double>(b);
                        };
                        return std::visit([&](auto bound) { return lessEqual(bound, raw); }, range.min)
                            && std::visit([&](auto bound) { return lessEqual(raw, bound); }, range.max);
                    });
                if (!ordinary)
                    return;
            }
        }
        // The histogram retains the exact integer spelling. A partial set of
        // JS-representable values cannot establish the range of this field.
        if constexpr (std::is_integral_v<decltype(raw)>) {
            if (raw < -9007199254740991LL || raw > 9007199254740991LL) {
                summary.ordinaryNumericIncomplete = true;
                return;
            }
        } else if (!std::isfinite(raw)) {
            summary.ordinaryNumericIncomplete = true;
            return;
        }
        addNumeric(summary, static_cast<double>(raw));
    };
    switch (node->type()) {
    case simfil::ValueType::Undef:
        ++summary.missing;
        break;
    case simfil::ValueType::Null:
        ++summary.nulls;
        break;
    case simfil::ValueType::Bool:
        ++summary.booleans;
        break;
    case simfil::ValueType::Int: {
        ++summary.integers;
        auto const value = std::get<int64_t>(node->value());
        addOrdinaryNumeric(value);
        addHistogram(summary, std::to_string(value), distinctLimit);
        break;
    }
    case simfil::ValueType::Float: {
        ++summary.numbers;
        auto const value = std::get<double>(node->value());
        addOrdinaryNumeric(value);
        addHistogram(
            summary,
            numericHistogramValue(value),
            distinctLimit);
        break;
    }
    case simfil::ValueType::String: {
        auto const value = node->value();
        auto text = std::string{};
        if (auto string = std::get_if<std::string>(&value)) {
            text = *string;
        }
        else if (
            auto string = std::get_if<std::string_view>(&value))
        {
            text = std::string(*string);
        }
        ++summary.strings;
        addHistogram(summary, std::move(text), distinctLimit);
        break;
    }
    case simfil::ValueType::Bytes:
        ++summary.blobs;
        break;
    case simfil::ValueType::Bitmask:
        ++summary.bitmasks;
        addHistogram(
            summary,
            fmt::format("0x{:016x}", value.as<simfil::ValueType::Bitmask>().bits),
            distinctLimit);
        break;
    case simfil::ValueType::TransientObject:
    case simfil::ValueType::Object:
        ++summary.objects;
        break;
    case simfil::ValueType::Array:
        ++summary.lists;
        break;
    default:
        ++summary.unknown;
        break;
    }
}

/**
 * Rank the retained histogram by frequency and fold both capacity drops and
 * output-truncated buckets into otherCount. Numeric aggregates are independent
 * of histogram admission.
 */
auto summaryToJsValue(
    ValueSummary const& summary,
    uint32_t histogramLimit) -> erdblick::JsValue
{
    using erdblick::JsValue;
    auto result = JsValue::Dict({
        {"count", JsValue(static_cast<double>(summary.count))},
        {"missing", JsValue(static_cast<double>(summary.missing))},
        {"nulls", JsValue(static_cast<double>(summary.nulls))},
        {"specials", JsValue(static_cast<double>(summary.specials))},
        {"kinds",
         JsValue::Dict({
             {"integer", JsValue(static_cast<double>(summary.integers))},
             {"number", JsValue(static_cast<double>(summary.numbers))},
             {"boolean", JsValue(static_cast<double>(summary.booleans))},
             {"string", JsValue(static_cast<double>(summary.strings))},
             {"object", JsValue(static_cast<double>(summary.objects))},
             {"list", JsValue(static_cast<double>(summary.lists))},
             {"blob", JsValue(static_cast<double>(summary.blobs))},
             {"bitmask", JsValue(static_cast<double>(summary.bitmasks))},
             {"unknown", JsValue(static_cast<double>(summary.unknown))},
         })},
        {"otherCount", JsValue(static_cast<double>(summary.histogramDropped))},
        {"distinctLimitReached", JsValue(summary.distinctLimitReached)},
    });
    if (summary.ordinaryNumericIncomplete)
        result.set("ordinaryNumericIncomplete", JsValue(true));
    if (summary.schemaType)
        result.set("schemaType", JsValue::fromSchema(summary.schemaType));
    if (summary.numericCount > 0) {
        result.set("numeric", JsValue::Dict({
            {"count",
             JsValue(static_cast<double>(summary.numericCount))},
            {"min", JsValue(summary.numericMin)},
            {"max", JsValue(summary.numericMax)},
            {"sum", JsValue(summary.numericSum)},
            {"average",
             JsValue(
                 summary.numericSum /
                 static_cast<double>(summary.numericCount))},
        }));
    }

    std::vector<std::pair<std::string, uint64_t>> entries(
        summary.histogram.begin(),
        summary.histogram.end());
    std::sort(
        entries.begin(),
        entries.end(),
        [](auto const& left, auto const& right) {
            return left.second != right.second
                ? left.second > right.second
                : left.first < right.first;
        });
    auto histogram = JsValue::List();
    auto otherCount = summary.histogramDropped;
    for (size_t index = 0; index < entries.size(); ++index) {
        if (index >= histogramLimit) {
            otherCount += entries[index].second;
            continue;
        }
        histogram.push(JsValue::Dict({
            {"value", JsValue(entries[index].first)},
            {"count",
             JsValue(static_cast<double>(entries[index].second))},
        }));
    }
    result.set("histogram", histogram);
    result.set("otherCount", JsValue(static_cast<double>(otherCount)));
    return result;
}

}

namespace erdblick
{

IncomingInspection::IncomingInspection(std::string const& manifest, std::string const& targetKey,
                                       std::string const& featureId)
    : collection_(mapget::IncomingRelationCollection::fromJson(nlohmann::json::parse(manifest)))
{
    if (collection_.target_.toString() != targetKey || collection_.featureId_ != featureId)
        throw std::invalid_argument("Incoming manifest does not belong to the selected feature");
}

void IncomingInspection::addSnapshot(TileFeatureLayer const& layer)
{
    if (snapshots_.size() >= mapget::IncomingRelationCollection::MaxSnapshots)
        throw std::invalid_argument("Incoming snapshot limit exceeded");
    snapshots_.push_back(layer.model_);
}

NativeJsValue IncomingInspection::inspectionModel() const
{
    mapget::FeatureInspectionView view(collection_, snapshots_);
    return *InspectionConverter().convertIncoming(view);
}


/**
 * Constructor accepting a shared pointer to the original `TileFeatureLayer` class.
 * @param self Shared pointer to `mapget::TileFeatureLayer`.
 */
TileFeatureLayer::TileFeatureLayer(std::shared_ptr<mapget::TileFeatureLayer> self)
    : model_(std::move(self)) {}

/**
 * Retrieves the ID of the tile feature layer as a string.
 * @return The ID string.
 */
std::string TileFeatureLayer::id() const
{
    return model_->id().toString();
}

/** Retrieves the signed packed NDS.Live tile ID. */
int32_t TileFeatureLayer::tileId() const
{
    return model_->tileId().value();
}

NativeJsValue TileFeatureLayer::partition() const
{
    return *JsValue::fromPartition(model_->partitionId());
}

/**
 * Gets the number of features in the tile.
 * @return The number of features.
 */
uint32_t TileFeatureLayer::numFeatures() const
{
    return model_->numRoots();
}

uint64_t TileFeatureLayer::numVertices() const
{
    return model_->numVertices();
}

/**
 * Retrieves the center point of the tile, including the zoom level as the Z coordinate.
 * @return The center point of the tile.
 */
mapget::Point TileFeatureLayer::center() const
{
    auto result = model_->geometryAnchor();
    if (model_->partitionId().kind() == mapget::PartitionKind::Tile) {
        result.z = model_->tileId().level();
    }
    return result;
}

/**
 * Retrieves the legal information / copyright of the tile feature layer as a string.
 * @return The legal information string.
 */
std::string TileFeatureLayer::legalInfo() const
{
    return model_->legalInfo() ? *model_->legalInfo() : "";
}

/**
 * Finds a feature within the tile by its ID.
 * @param id The ID of the feature to find.
 * @return A pointer to the found feature, or `nullptr` if not found.
 */
mapget::model_ptr<mapget::Feature> TileFeatureLayer::find(const std::string& id) const
{
    return model_->find(id);
}

bool TileFeatureLayer::hasGlbAttachment() const
{
    return model_ && model_->glbAttachmentName().has_value();
}

std::string TileFeatureLayer::glbAttachmentName() const
{
    return model_ && model_->glbAttachmentName()
        ? *model_->glbAttachmentName()
        : std::string{};
}

/**
 * Finds the index of a feature based on its type and ID parts.
 * @param type The type of the feature.
 * @param idParts The parts of the feature's ID.
 * @return The index of the feature, or `-1` if not found.
 */
int32_t TileFeatureLayer::findFeatureIndex(std::string type, NativeJsValue idParts) const
{
    auto idPartsKvp = JsValue(idParts).toKeyValuePairs();
    if (auto result = model_->find(type, idPartsKvp))
        return result->addr().index();
    return -1;
}

std::string TileFeatureLayer::featureIdByAddress(uint32_t address) const
{
    if (address >= model_->numRoots()) {
        return {};
    }
    uint32_t currentIndex = 0;
    for (auto&& feature : *model_) {
        if (currentIndex++ != address) {
            continue;
        }
        if (auto featureId = feature->id()) {
            return featureId->toString();
        }
        return {};
    }
    return {};
}

mapget::model_ptr<mapget::Feature> TileFeatureLayer::featureByAddress(uint32_t address) const
{
    if (address >= model_->numRoots()) {
        return {};
    }
    uint32_t currentIndex = 0;
    for (auto&& feature : *model_) {
        if (currentIndex++ == address) {
            return feature;
        }
    }
    return {};
}

TileFeatureLayer::~TileFeatureLayer() = default;

/**
 * Constructor accepting a shared pointer to the original `TileSourceDataLayer` class.
 * @param self Shared pointer to `mapget::TileSourceDataLayer`.
 */
TileSourceDataLayer::TileSourceDataLayer(std::shared_ptr<mapget::TileSourceDataLayer> self)
    : model_(std::move(self)) {}

/**
 * Retrieves the source data address format of the layer.
 * @return The address format.
 */
mapget::TileSourceDataLayer::SourceDataAddressFormat TileSourceDataLayer::addressFormat() const
{
    return model_->sourceDataAddressFormat();
}

/**
 * Converts the layer's data to a JSON string with indentation.
 * @return The JSON representation of the layer.
 */
std::string TileSourceDataLayer::toJson() const
{
    return model_->toJson().dump(2);
}

/**
 * Converts the `SourceDataLayer` hierarchy to the shared inspection-node model.
 *
 * Reusing `InspectionConverter::finalizeTree()` gives source data the same
 * stable node identities and propagated scalar summaries as feature data.
 */
NativeJsValue TileSourceDataLayer::toObject() const
{
    using namespace erdblick;
    using namespace mapget;
    using namespace simfil;

    const auto& strings = *model_->strings();
    using InspectionNode = InspectionConverter::InspectionNode;
    using InspectionValueType = InspectionConverter::ValueType;
    std::function<InspectionNode(JsValue, simfil::ModelNode const&, simfil::SchemaType)> visit;

    auto visitAddress = [&](SourceDataAddress const& addr) {
        if (model_->sourceDataAddressFormat() == mapget::TileSourceDataLayer::SourceDataAddressFormat::BitRange) {
            auto res = JsValue::Dict();
            res.set("offset", JsValue(addr.bitOffset()));
            res.set("size", JsValue(addr.bitSize()));
            return res;
        } else {
            return JsValue(addr.u64());
        }
    };

    auto visitObject = [&](JsValue key, simfil::ModelNode const& node) {
        InspectionNode result;
        result.key_ = std::move(key);
        if (node.addr().column() == mapget::TileSourceDataLayer::Compound) {
            auto compound = model_->resolve<SourceDataCompoundNode>(node);
            result.address_ = visitAddress(compound->sourceDataAddress());
            result.addressScope_ = compound->isSourceDataAddressScope();
            result.schemaType_ = compound->schemaName();
        }
        for (const auto& [field, v] : node.fields()) {
            if (auto k = strings.resolve(field); k && v) {
                result.children_.push_back(visit(
                    JsValue(std::string(*k)),
                    *v,
                    simfil::Value::field(node, *v, field).schemaType()));
            }
        }
        return result;
    };

    visit = [&](JsValue key, simfil::ModelNode const& node, simfil::SchemaType schemaType)
    {
        InspectionNode result;
        result.key_ = std::move(key);
        if (result.setScalarValue(simfil::Value::field(node).withSchemaType(std::move(schemaType))))
            return result;
        switch (node.type()) {
        case simfil::ValueType::Object:
            return visitObject(std::move(result.key_), node);
        case simfil::ValueType::Array: {
            result.type_ = InspectionValueType::ArrayBit;
            uint32_t index = 0;
            for (auto const& item : node) {
                result.children_.push_back(visit(
                    JsValue(index),
                    *item,
                    simfil::Value::at(node, *item, index).schemaType()));
                ++index;
            }
            break;
        }
        default: break;
        }
        return result;
    };

    if (model_->numRoots() == 0)
        return *JsValue::Dict();

    auto root = model_->root(0);
    if (!root)
        raise(root.error().message);

    auto inspectionRoot = visit(JsValue("root"), **root, {});
    InspectionConverter::finalizeTree(inspectionRoot);
    return *inspectionRoot.toJsValue(std::string_view{});
}

std::string TileSourceDataLayer::getError() const
{
    return model_->error() ? *model_->error() : "";
}

TileSubsetLayer::TileSubsetLayer(std::shared_ptr<mapget::TileSubsetLayer> self)
    : model_(std::move(self)) {}

std::string TileSubsetLayer::id() const
{
    return model_->id().toString();
}

std::string TileSubsetLayer::stringPoolId() const
{
    return model_->stringPoolId();
}

std::string TileSubsetLayer::mapId() const
{
    return model_->mapId();
}

std::string TileSubsetLayer::layerId() const
{
    return model_->layerInfo() ? model_->layerInfo()->layerId_ : "";
}

int32_t TileSubsetLayer::tileId() const
{
    return model_->tileId().value();
}

NativeJsValue TileSubsetLayer::partition() const
{
    return *JsValue::fromPartition(model_->partitionId());
}

std::string TileSubsetLayer::filterId() const
{
    return model_->filterId();
}

uint64_t TileSubsetLayer::generation() const
{
    return model_->generation();
}

uint32_t TileSubsetLayer::numChannels() const
{
    return static_cast<uint32_t>(model_->size());
}

uint32_t TileSubsetLayer::numEntries() const
{
    uint64_t count = 0;
    model_->forEachChannel([&](mapget::model_ptr<mapget::TileSubsetChannel> const& channel) {
        count += channel->entryCount();
        return count <= std::numeric_limits<uint32_t>::max();
    });
    return static_cast<uint32_t>(
        std::min<uint64_t>(count, std::numeric_limits<uint32_t>::max()));
}

NativeJsValue TileSubsetLayer::info() const
{
    return *jsonToJsValue(model_->info());
}

NativeJsValue TileSubsetLayer::dependencies() const
{
    auto result = JsValue::List();
    for (auto const& dependency : model_->dependencies()) {
        result.push(JsValue::Dict({
            {"sourceTileKey", JsValue(dependency.sourceTileKey_.toString())},
            {"mapId", JsValue(dependency.sourceTileKey_.mapId_)},
            {"layerId", JsValue(dependency.sourceTileKey_.layerId_)},
            {"partition", JsValue::fromPartition(dependency.sourceTileKey_.partitionId_)},
            {"sourceFeatureCount", JsValue(dependency.sourceFeatureCount_)},
            {"sourceId", JsValue(dependency.sourceId_)},
        }));
    }
    return *result;
}

NativeJsValue TileSubsetLayer::issues() const
{
    auto result = JsValue::List();
    for (auto const& issue : model_->issues()) {
        nlohmann::json scope = issue.scope_;
        result.push(JsValue::Dict({
            {"channelId", JsValue(issue.channelId_)},
            {"expression", JsValue(issue.expression_)},
            {"scope", JsValue(scope.get<std::string>())},
            {"message", JsValue(issue.message_)},
            {"occurrenceCount", JsValue(static_cast<double>(issue.occurrenceCount_))},
        }));
    }
    return *result;
}

std::string TileSubsetLayer::glbAttachmentName() const
{
    return model_->glbAttachmentName().value_or(std::string{});
}

NativeJsValue TileSubsetLayer::channelSchema(
    uint32_t channelOrdinal) const
{
    auto channel = model_->at(channelOrdinal);
    if (!channel) {
        return *JsValue::Undefined();
    }
    auto featureFields = JsValue::List();
    for (auto const& field : channel->featureFields()) {
        featureFields.push(JsValue(field));
    }
    auto entryFields = JsValue::List();
    for (auto const& field : channel->entryFields()) {
        entryFields.push(JsValue(field));
    }
    nlohmann::json scope = channel->scope();
    return *JsValue::Dict({
        {"channelId", JsValue(channel->channelId())},
        {"scope", JsValue(scope.get<std::string>())},
        {"featureFields", featureFields},
        {"entryFields", entryFields},
        {"entryCount",
         JsValue(static_cast<double>(channel->entryCount()))},
    });
}

NativeJsValue TileSubsetLayer::entryRange(
    uint32_t channelOrdinal,
    uint32_t offset,
    uint32_t limit,
    bool includePosition) const
{
    auto channel = model_->at(channelOrdinal);
    if (!channel) {
        return *JsValue::List();
    }
    auto const count = channel->entryCount();
    auto const begin = std::min<size_t>(offset, count);
    auto const end = limit == 0
        ? count
        : std::min<size_t>(
              count,
              begin + static_cast<size_t>(limit));
    auto entries = JsValue::List();
    auto append = [&](
                      size_t index,
                      mapget::model_ptr<mapget::FeatureId> const& featureId,
                      mapget::model_ptr<mapget::GeometryCollection> const& geometry,
                      mapget::model_ptr<mapget::Array> const& values,
                      std::vector<mapget::ProjectedValueError> const& valueErrors,
                      mapget::model_ptr<mapget::AttributeValidityEntry> const& attribute = {},
                      mapget::model_ptr<mapget::ShapePointEntry> const& point = {}) {
        if (index < begin || index >= end || !featureId) {
            return;
        }
        // Search/hover rows address the evaluated owned feature. Mapget does
        // not expand cross-map relation targets into these host rows; those
        // references remain structural in inspection and render picking.
        auto entry = JsValue::Dict({
            {"mapTileKey", JsValue(model_->id().toString())},
            {"featureId", JsValue(featureId->toString())},
            {"resultIndex", JsValue(static_cast<double>(index))},
            {"values", values ? projectedValue(*values, *model_->strings()) : JsValue::List()},
        });
        auto errors = JsValue::List();
        for (auto const& error : valueErrors) {
            errors.push(JsValue::Dict({
                {"expressionIndex", JsValue(error.expressionIndex_)},
                {"stage", JsValue(error.stage_)},
                {"message", JsValue(error.message_)},
            }));
        }
        entry.set("valueErrors", errors);
        if (includePosition) {
            auto const center = point ? std::optional{point->position()} : subsetGeometryCenter(geometry);
            if (center) {
                auto const cartesian =
                    wgsToCartesian<mapget::Point>(*center);
                entry.set("position", JsValue::Dict({
                    {"cartesian", JsValue(cartesian)},
                    {"cartographic", JsValue(*center)},
                }));
            }
        }
        if (attribute) {
            if (auto attributeIndex = attribute->attributeIndex()) {
                entry.set("attributeIndex", JsValue(*attributeIndex));
            }
            entry.set("hasValidity", JsValue(attribute->hasValidity()));
            entry.set("validityIndex", JsValue(attribute->validityIndex()));
            entry.set("validityCount", JsValue(attribute->validityCount()));
        }
        if (point) {
            entry.set("geometryOrdinal", JsValue(point->geometryOrdinal()));
            entry.set("pointIndex", JsValue(point->pointIndex()));
            if (auto sample = point->sampleLocator())
                entry.set("sampleLocator", JsValue::fromSampleLocator(*sample));
        }
        entries.push(entry);
    };

    size_t index = 0;
    switch (channel->scope()) {
    case mapget::Scope::Feature:
        channel->forEachFeatureEntry(
            [&](mapget::model_ptr<mapget::FeatureEntry> const& entry) {
                append(
                    index++,
                    entry->featureId(),
                    entry->geometry(),
                    entry->values(), entry->valueErrors());
                return index < end;
            });
        break;
    case mapget::Scope::Attribute:
        channel->forEachAttributeValidityEntry(
            [&](mapget::model_ptr<mapget::AttributeValidityEntry> const& entry) {
                auto const current = index++;
                if (current < begin || current >= end) {
                    return index < end;
                }
                append(
                    current,
                    entry->featureId(),
                    entry->geometry(),
                    entry->values(), entry->valueErrors(), entry);
                return index < end;
            });
        break;
    case mapget::Scope::ShapePoint:
        for (auto row = begin; row < end; ++row) {
            auto const entry = channel->shapePointEntryAt(row);
            append(row, entry->featureId(), {}, entry->values(), entry->valueErrors(), {}, entry);
        }
        break;
    case mapget::Scope::Relation:
        channel->forEachRelationEntry(
            [&](mapget::model_ptr<mapget::RelationEntry> const& entry) {
                auto source = entry->source();
                append(
                    index++,
                    source
                        ? source->featureId()
                        : mapget::model_ptr<mapget::FeatureId>{},
                    entry->sourceGeometry(),
                    entry->values(), entry->valueErrors());
                return index < end;
            });
        break;
    case mapget::Scope::Group:
        channel->forEachGroupEntry(
            [&](mapget::model_ptr<mapget::GroupEntry> const& entry) {
                append(
                    index++,
                    entry->representativeFeatureId(),
                    entry->geometry(),
                    entry->values(), entry->valueErrors());
                return index < end;
            });
        break;
    }
    return *entries;
}

NativeJsValue TileSubsetLayer::valueSummaries(
    uint32_t channelOrdinal,
    uint32_t histogramLimit,
    uint32_t distinctLimit) const
{
    auto channel = model_->at(channelOrdinal);
    if (!channel) {
        return *JsValue::Undefined();
    }
    histogramLimit = std::clamp<uint32_t>(
        histogramLimit == 0 ? 16U : histogramLimit,
        1U,
        256U);
    distinctLimit = std::clamp<uint32_t>(
        distinctLimit == 0 ? 512U : distinctLimit,
        1U,
        8192U);
    // Projection slots contain expression result streams. Keep schema identities
    // separate so the UI can distinguish ordinary values from schema specials.
    auto const fields =
        channel->scope() == mapget::Scope::Feature
            ? channel->featureFields()
            : channel->entryFields();
    auto summaries = std::vector<std::vector<ValueSummary>>(fields.size());
    auto summarize = [&](mapget::model_ptr<mapget::Array> const& values) {
        for (size_t field = 0; field < fields.size(); ++field) {
            auto results = values && field < values->size()
                ? values->at(static_cast<int64_t>(field))
                : simfil::ModelNode::Ptr{};
            if (!results || results->type() != simfil::ValueType::Array || results->size() == 0) {
                summarizeNode(summaries[field], {}, distinctLimit);
                continue;
            }
            // Summarize the expression's result stream, not its transport
            // wrapper. One returned array remains one list-valued result.
            for (auto const& value : *results) {
                summarizeNode(summaries[field], value, distinctLimit);
            }
        }
    };
    switch (channel->scope()) {
    case mapget::Scope::Feature:
        channel->forEachFeatureEntry([&](auto const& entry) {
            summarize(entry->values());
            return true;
        });
        break;
    case mapget::Scope::Attribute:
        channel->forEachAttributeValidityEntry([&](auto const& entry) {
            summarize(entry->values());
            return true;
        });
        break;
    case mapget::Scope::ShapePoint:
        channel->forEachShapePointEntry([&](auto const& entry) {
            summarize(entry->values());
            return true;
        });
        break;
    case mapget::Scope::Relation:
        channel->forEachRelationEntry([&](auto const& entry) {
            summarize(entry->values());
            return true;
        });
        break;
    case mapget::Scope::Group:
        channel->forEachGroupEntry([&](auto const& entry) {
            summarize(entry->values());
            return true;
        });
        break;
    }

    auto resultFields = JsValue::List();
    for (size_t index = 0; index < fields.size(); ++index) {
        for (auto const& summary : summaries[index]) {
            resultFields.push(JsValue::Dict({
                {"source", JsValue("resultField")},
                {"index", JsValue(static_cast<double>(index))},
                {"expression", JsValue(fields[index])},
                {"summary", summaryToJsValue(summary, histogramLimit)},
            }));
        }
    }
    // Traces belong to the subset request, not to the selected channel. Reuse
    // the same bounded aggregation so either source can drive the value editor.
    auto traces = JsValue::List();
    for (size_t traceIndex = 0;
         traceIndex < model_->traceCount();
         ++traceIndex)
    {
        auto trace = model_->traceAt(traceIndex);
        if (!trace) {
            continue;
        }
        auto summaries = std::vector<ValueSummary>{};
        if (auto values = trace->values()) {
            for (uint32_t index = 0; index < values->size(); ++index) {
                summarizeNode(summaries, values->at(index), distinctLimit);
            }
        }
        for (auto const& summary : summaries) {
            traces.push(JsValue::Dict({
                {"source", JsValue("trace")},
                {"name", JsValue(trace->name())},
                {"calls", JsValue(static_cast<double>(trace->calls()))},
                {"totalus", JsValue(static_cast<double>(trace->totalUs().count()))},
                {"summary", summaryToJsValue(summary, histogramLimit)},
            }));
        }
    }
    return *JsValue::Dict({
        {"resultFields", resultFields},
        {"traces", traces},
    });
}

std::string TileSubsetLayer::pointCloudPoint(std::string const& text) const
{
    using Json=nlohmann::json;
    auto request=Json::parse(text);
    auto channel=model_->at(request.at("channelOrdinal").get<uint32_t>());
    if(!channel)return "null";
    const auto sourceCount=request.at("sourceCount").get<uint64_t>();
    mapget::PointCloudIndexSelection selection(sourceCount,request.at("recordCount").get<uint32_t>());
    auto sourceIndex=selection.index(request.at("ordinal").get<uint64_t>());
    auto name=request.value("geometryName",Json(nullptr));
    auto append=[&](auto const& collection){
        Json result=nullptr;
        if(!collection)return result;
        const auto filter=name.is_string()?std::optional<std::string>{name.get<std::string>()}:std::nullopt;
        if(mapget::PointCloudGeometrySample::count(collection,filter)!=sourceCount)return result;
        collection->forEachGeometry([&](auto const& geometry){
            if(geometry->geomType()!=mapget::GeomType::Points || (filter&&geometry->name()!=*filter))return true;
            if(sourceIndex>=geometry->numPoints()){sourceIndex-=geometry->numPoints();return true;}
            auto point=geometry->pointAt(sourceIndex);
            result=Json::array({point.x,point.y,point.z});return false;
        });
        return result;
    };
    Json result=nullptr;uint32_t index=0;
    const auto ordinal=request.at("entryOrdinal").get<uint32_t>();
    auto visit = [&](auto const& entry)
    {
        if (index++ != ordinal)
            return true;
        result = append(entry->geometry());
        return false;
    };
    if(channel->scope()==mapget::Scope::Feature)channel->forEachFeatureEntry(visit);
    else if(channel->scope()==mapget::Scope::Attribute)channel->forEachAttributeValidityEntry(visit);
    else if(channel->scope()==mapget::Scope::Group)channel->forEachGroupEntry(visit);
    else if(channel->scope()==mapget::Scope::Relation)channel->forEachRelationEntry([&](auto const& entry){
        if(index++!=ordinal)return true;
        auto endpoint=request.value("endpointRole",0)==2?entry->target():entry->source();
        if(endpoint)result=append(endpoint->geometry());
        return false;
    });
    return result.dump();
}

std::string TileSubsetLayer::snapGeometry(uint32_t channelOrdinal, uint32_t entryOrdinal) const
{
    nlohmann::json result = {{"parts", nlohmann::json::array()}, {"surface", false}, {"surfaceHasHeight", false}};
    auto& parts = result["parts"];
    auto channel = model_->at(channelOrdinal);
    if (!channel) return result.dump();
    uint32_t index = 0; size_t count = 0;
    auto fields = channel->featureFields();
    auto verticesField=std::ranges::find(fields,"attributes.drawing.snapVertices");
    auto heightField = std::ranges::find(fields, "attributes.drawing.heightState");
    // Attribute fields and host fields have independent slots. Height provenance
    // belongs to the host, just like the renderer's feature expressions.
    auto append = [&](auto const& collection, auto const& values) {
        bool knownHeight = true;
        if (heightField != fields.end()) {
            auto field = static_cast<size_t>(heightField - fields.begin());
            auto state = values && field < values->size() ? values->at(field)->toJson() : nlohmann::json();
            knownHeight = state.is_array() && state.size() == 1 && state[0] == "present";
        }
        nlohmann::json controls=nullptr;
        if(verticesField!=fields.end()&&values){
            auto field=static_cast<size_t>(verticesField-fields.begin());
            if(field<values->size()){
                auto projected=values->at(field)->toJson();
                if(projected.is_array()&&projected.size()==1&&projected[0].is_array())controls=projected[0];
            }
        }
        if(!controls.is_null())parts.push_back({{"points",controls},{"line",false},{"closed",false}});
        if (collection) collection->forEachGeometry([&](auto const& geometry) {
            if(geometry->name()=="drawing-surface-edge")return true;
            auto kind = geometry->geomType();
            if (kind != mapget::GeomType::Points && kind != mapget::GeomType::Line && kind != mapget::GeomType::Polygon && kind != mapget::GeomType::Mesh) return true;
            // Surface acquisition reads the rendered physical depth. Never copy
            // mesh triangles to JavaScript or count them against source refinement.
            if (kind == mapget::GeomType::Mesh || kind == mapget::GeomType::Polygon) {
                result["surface"] = true;
                result["surfaceHasHeight"] = knownHeight;
            }
            if (kind == mapget::GeomType::Mesh) return true;
            count += geometry->numPoints();
            if (count > 20000) { parts = nullptr; return true; }
            if (parts.is_null()) return true;
            nlohmann::json points = nlohmann::json::array();
            geometry->forEachPoint([&](auto const& p) {
                points.push_back(knownHeight ? nlohmann::json::array({p.x,p.y,p.z}) : nlohmann::json::array({p.x,p.y}));
                return true;
            });
            parts.push_back({{"points", points},{"vertices",controls.is_null()}, {"line", kind == mapget::GeomType::Line || kind == mapget::GeomType::Polygon}, {"closed", kind == mapget::GeomType::Polygon}});
            return true;
        });
    };
    if (channel->scope() == mapget::Scope::Feature) channel->forEachFeatureEntry([&](auto const& entry) {
        if (index++ != entryOrdinal) return true;
        append(entry->geometry(), entry->values());
        return false;
    });
    else if (channel->scope() == mapget::Scope::Attribute) channel->forEachAttributeValidityEntry([&](auto const& entry) {
        if (index++ != entryOrdinal) return true;
        // Generated labels/markers are presentation, never editable geometry targets.
        if (entry->featureId() && entry->featureId()->typeId() == "DrawingFeature" &&
            entry->attributeLayer() == "DrawingDecorations") return false;
        append(entry->geometry(), entry->hostValues());
        return false;
    });
    return result.dump();
}

NativeJsValue TileSubsetLayer::resolvePick(
    uint32_t channelOrdinal,
    uint32_t entryOrdinal,
    uint32_t endpointRole) const
{
    auto channel = model_->at(channelOrdinal);
    if (!channel) {
        return *JsValue::Undefined();
    }

    auto result = JsValue::Dict({
        {"channelOrdinal", JsValue(channelOrdinal)},
        {"entryOrdinal", JsValue(entryOrdinal)},
        {"endpointRole", JsValue(endpointRole)},
        {"channelId", JsValue(channel->channelId())},
    });
    auto setFeatureId = [&](mapget::model_ptr<mapget::FeatureId> const& id) {
        if (id) {
            if (id->externalMapId())
                result.set("featureReference", JsValue::fromFeatureId(*id));
            else
                result.set("featureId", JsValue(id->toString()));
            result.set("featureType", JsValue(std::string(id->typeId())));
        }
    };

    switch (channel->scope()) {
    case mapget::Scope::Feature: {
        uint32_t current = 0;
        channel->forEachFeatureEntry([&](mapget::model_ptr<mapget::FeatureEntry> const& entry) {
            if (current++ != entryOrdinal) {
                return true;
            }
            setFeatureId(entry->featureId());
            return false;
        });
        break;
    }
    case mapget::Scope::Attribute: {
        uint32_t current = 0;
        channel->forEachAttributeValidityEntry(
            [&](mapget::model_ptr<mapget::AttributeValidityEntry> const& entry) {
                if (current++ != entryOrdinal) {
                    return true;
                }
                setFeatureId(entry->featureId());
                if (auto index = entry->attributeIndex()) {
                    result.set("attributeIndex", JsValue(*index));
                }
                result.set("hasValidity", JsValue(entry->hasValidity()));
                result.set("validityIndex", JsValue(entry->validityIndex()));
                result.set("validityCount", JsValue(entry->validityCount()));
                return false;
            });
        break;
    }
    case mapget::Scope::ShapePoint: {
        auto const entry = channel->shapePointEntryAt(entryOrdinal);
        auto const* source = model_->localSourceDependency();
        if (entry && source) {
            setFeatureId(entry->featureId());
            result.set("scope", JsValue("shapepoint"));
            result.set("geometryOrdinal", JsValue(entry->geometryOrdinal()));
            result.set("pointIndex", JsValue(entry->pointIndex()));
            if (auto sample = entry->sampleLocator())
                result.set("sampleLocator", JsValue::fromSampleLocator(*sample));
            auto const position = entry->position();
            result.set("vertexPosition", JsValue::List({JsValue(position.x), JsValue(position.y), JsValue(position.z)}));
            auto const fields = channel->entryFields();
            if (!fields.empty() && fields.back().starts_with(StyleFilterPlan::PointValuesPrefix)) {
                if (auto values = entry->values(); values && values->size() == fields.size()) {
                    if (auto samples = values->at(fields.size() - 1); samples && samples->size())
                        result.set("pointValues", projectedValue(*samples, *model_->strings()));
                }
            }
            result.set("sourceId", JsValue(source->sourceId_));
        }
        break;
    }
    case mapget::Scope::Relation: {
        uint32_t current = 0;
        channel->forEachRelationEntry([&](mapget::model_ptr<mapget::RelationEntry> const& entry) {
            if (current++ != entryOrdinal) {
                return true;
            }
            auto endpoint = endpointRole == 2 ? entry->target() : entry->source();
            setFeatureId(endpoint ? endpoint->featureId() : mapget::model_ptr<mapget::FeatureId>{});
            if (auto source = entry->source(); source && source->featureId() &&
                !source->featureId()->externalMapId()) {
                auto const sourceFeatureId =
                    source->featureId()->toString();
                result.set(
                    "relationSourceFeatureId",
                    JsValue(sourceFeatureId));
                if (auto relationIndex =
                        relationIndexForSource(
                            entry->relationId(),
                            sourceFeatureId))
                {
                    result.set(
                        "relationIndex",
                        JsValue(*relationIndex));
                }
            }
            else if (source && source->featureId()) {
                result.set("relationSourceReference", JsValue::fromFeatureId(*source->featureId()));
            }
            result.set("relationId", JsValue(entry->relationId()));
            result.set("relationName", JsValue(entry->name()));
            result.set("twoway", JsValue(entry->twoway()));
            return false;
        });
        break;
    }
    case mapget::Scope::Group: {
        uint32_t current = 0;
        channel->forEachGroupEntry([&](mapget::model_ptr<mapget::GroupEntry> const& entry) {
            if (current++ != entryOrdinal) {
                return true;
            }
            setFeatureId(entry->representativeFeatureId());
            auto members = JsValue::List();
            auto references = JsValue::List();
            if (auto memberIds = entry->memberFeatureIds()) {
                for (uint32_t index = 0; index < memberIds->size(); ++index) {
                    auto node = memberIds->at(index);
                    auto member = node
                        ? model_->resolve<mapget::FeatureId>(*node)
                        : mapget::model_ptr<mapget::FeatureId>{};
                    if (member) {
                        if (member->externalMapId())
                            references.push(JsValue::fromFeatureId(*member));
                        else
                            members.push(JsValue(member->toString()));
                    }
                }
            }
            result.set("memberFeatureIds", members);
            result.set("memberFeatureReferences", references);
            return false;
        });
        break;
    }
    }
    return *result;
}

NativeJsValue TileSubsetLayer::findPickReferences(
    std::string const& featureId,
    std::string const& scope,
    int64_t entryIndex,
    int64_t validityIndex) const
{
    auto result = JsValue::List();
    auto append = [&](uint32_t channelOrdinal,
                      uint32_t entryOrdinal,
                      uint32_t endpointRole) {
        result.push(JsValue::Dict({
            {"channelOrdinal", JsValue(channelOrdinal)},
            {"entryOrdinal", JsValue(entryOrdinal)},
            {"endpointRole", JsValue(endpointRole)},
        }));
    };
    auto matches = [&](mapget::model_ptr<mapget::FeatureId> const& candidate) {
        return candidate && !candidate->externalMapId() && candidate->toString() == featureId;
    };

    uint32_t channelOrdinal = 0U;
    model_->forEachChannel(
        [&](mapget::model_ptr<mapget::TileSubsetChannel> const& channel) {
            auto const currentChannel = channelOrdinal++;
            if (!channel) {
                return true;
            }
            uint32_t entryOrdinal = 0U;
            switch (channel->scope()) {
            case mapget::Scope::Feature:
                if (scope == "feature") {
                    channel->forEachFeatureEntry(
                        [&](mapget::model_ptr<mapget::FeatureEntry> const& entry) {
                            auto const currentEntry = entryOrdinal++;
                            if (matches(entry->featureId())) {
                                append(currentChannel, currentEntry, 0U);
                            }
                            return true;
                        });
                }
                break;
            case mapget::Scope::Attribute:
                if (scope == "attribute") {
                    channel->forEachAttributeValidityEntry(
                        [&](mapget::model_ptr<mapget::AttributeValidityEntry> const& entry) {
                            auto const currentEntry = entryOrdinal++;
                            auto const attributeIndex = entry->attributeIndex();
                            auto const validityMatches = validityIndex < 0
                                ? !entry->hasValidity()
                                : entry->hasValidity() &&
                                    entry->validityIndex() ==
                                        static_cast<uint32_t>(validityIndex);
                            if (matches(entry->featureId()) &&
                                attributeIndex && entryIndex >= 0 &&
                                *attributeIndex ==
                                    static_cast<uint32_t>(entryIndex) &&
                                validityMatches)
                            {
                                append(currentChannel, currentEntry, 0U);
                            }
                            return true;
                        });
                }
                break;
            case mapget::Scope::ShapePoint:
                // The dedicated reverse lookup also checks the provider and vertex ordinals.
                break;
            case mapget::Scope::Relation:
                channel->forEachRelationEntry(
                    [&](mapget::model_ptr<mapget::RelationEntry> const& entry) {
                        auto const currentEntry = entryOrdinal++;
                        auto source = entry->source();
                        auto target = entry->target();
                        auto sourceId = source
                            ? source->featureId()
                            : mapget::model_ptr<mapget::FeatureId>{};
                        auto targetId = target
                            ? target->featureId()
                            : mapget::model_ptr<mapget::FeatureId>{};
                        auto const sourceString = sourceId && !sourceId->externalMapId()
                            ? sourceId->toString()
                            : std::string{};
                        auto const relationIndex = sourceString.empty()
                            ? std::optional<uint32_t>{}
                            : relationIndexForSource(
                                entry->relationId(), sourceString);
                        auto const requestedEndpoint =
                            matches(sourceId) ||
                            (entry->twoway() && matches(targetId));
                        auto const requestedRelationIndex = requestedEndpoint
                            ? relationIndexForSource(
                                entry->relationId(), featureId)
                            : std::optional<uint32_t>{};
                        if (scope == "relation" && entryIndex >= 0 &&
                            requestedRelationIndex &&
                            *requestedRelationIndex ==
                                static_cast<uint32_t>(entryIndex))
                        {
                            append(currentChannel, currentEntry, 0U);
                            append(currentChannel, currentEntry, 1U);
                            append(currentChannel, currentEntry, 2U);
                        }
                        else if (scope == "feature" && !relationIndex) {
                            if (matches(sourceId)) {
                                append(currentChannel, currentEntry, 0U);
                                append(currentChannel, currentEntry, 1U);
                            }
                            if (matches(targetId)) {
                                append(currentChannel, currentEntry, 2U);
                            }
                        }
                        return true;
                    });
                break;
            case mapget::Scope::Group:
                if (scope == "feature") {
                    channel->forEachGroupEntry(
                        [&](mapget::model_ptr<mapget::GroupEntry> const& entry) {
                            auto const currentEntry = entryOrdinal++;
                            auto members = entry->memberFeatureIds();
                            bool matched = false;
                            if (members && members->size() > 1U) {
                                for (uint32_t index = 0U;
                                     index < members->size() && !matched;
                                     ++index)
                                {
                                    auto node = members->at(index);
                                    matched = matches(node
                                        ? model_->resolve<mapget::FeatureId>(*node)
                                        : mapget::model_ptr<mapget::FeatureId>{});
                                }
                            }
                            else {
                                matched = matches(
                                    entry->representativeFeatureId());
                            }
                            if (matched) {
                                append(currentChannel, currentEntry, 0U);
                            }
                            return true;
                        });
                }
                break;
            }
            return true;
        });
    return *result;
}

NativeJsValue TileSubsetLayer::findShapePointPickReferences(
    std::string const& featureId,
    uint32_t geometryOrdinal,
    uint32_t pointIndex,
    std::string const& sourceId) const
{
    return findVertexRows(featureId, geometryOrdinal, pointIndex, sourceId, nullptr);
}

NativeJsValue TileSubsetLayer::findShapePointSamplePickReferences(
    std::string const& featureId, uint32_t geometryOrdinal, uint32_t pointIndex,
    std::string const& sourceId, uint32_t attributeIndex, std::string const& fieldName,
    uint32_t candidateIndex) const
{
    mapget::ShapePointSampleLocator sample{attributeIndex, fieldName, candidateIndex};
    return findVertexRows(featureId, geometryOrdinal, pointIndex, sourceId, &sample);
}

NativeJsValue TileSubsetLayer::findVertexRows(
    std::string const& featureId, uint32_t geometryOrdinal, uint32_t pointIndex,
    std::string const& sourceId, mapget::ShapePointSampleLocator const* sample) const
{
    auto result = JsValue::List();
    auto const* source = model_->localSourceDependency();
    if (!source || source->sourceId_ != sourceId) {
        return *result;
    }
    uint32_t channelOrdinal = 0U;
    model_->forEachChannel([&](auto const& channel) {
        auto const currentChannel = channelOrdinal++;
        if (channel->scope() != mapget::Scope::ShapePoint) {
            return true;
        }
        uint32_t row = 0U;
        channel->forEachShapePointEntry([&](auto const& entry) {
            auto const currentRow = row++;
            if (entry->geometryOrdinal() != geometryOrdinal || entry->pointIndex() != pointIndex) {
                return true;
            }
            auto const id = entry->featureId();
            if (!id || id->externalMapId() || id->toString() != featureId) {
                return true;
            }
            auto const locator = entry->sampleLocator();
            if (sample && locator != *sample) return true;
            result.push(JsValue::Dict({
                {"channelOrdinal", JsValue(currentChannel)},
                {"entryOrdinal", JsValue(currentRow)},
                {"endpointRole", JsValue(0U)},
            }));
            // A vertex target includes every reading. An exact sample or ordinary
            // vertex has at most one matching row in this channel.
            return !sample && locator.has_value();
        });
        return true;
    });
    return *result;
}

std::string TileSubsetLayer::toJson() const
{
    return model_->toJson().dump(2);
}

bool TileSubsetLayer::copyDiagnostics(SharedUint8Array& output) const
{
    std::stringstream stream;
    auto written = model_->diagnostics().write(stream);
    if (!written) {
        return false;
    }
    output.writeToArray(stream.str());
    return true;
}

TileSubsetLayer::~TileSubsetLayer() = default;

} // namespace erdblick
