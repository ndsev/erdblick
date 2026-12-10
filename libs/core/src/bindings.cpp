#include <emscripten/bind.h>
#include <emscripten/val.h>
#include <emscripten/em_asm.h>
#include <emscripten/emscripten.h>
#include <malloc.h>
#include <stdlib.h>
#include <unistd.h>
#include <cxxabi.h>
#include <algorithm>
#include <optional>
#include <glm/trigonometric.hpp>

#include <sanitizer/lsan_interface.h>
#include <sanitizer/asan_interface.h>

#if defined(__has_feature)
#if __has_feature(address_sanitizer)
/** Configure LSan defaults for the WASM sanitizer build. */
const char *__lsan_default_options() {
    return "verbosity=1:malloc_context_size=64";
}
/** Configure ASan defaults for the WASM sanitizer build. */
const char *__asan_default_options() {
    return "verbosity=1:malloc_context_size=64:detect_container_overflow=0";
}
#endif
#endif

#include "aabb.h"
#include "buffer.h"
#include "drawing.h"
#include "interop/js-object.h"
#include "mapget/model/info.h"
#include "mapget/model/point.h"
#include "mapget/model/sourcedatalayer.h"
#include "mapget/model/simfilutil.h"
#include "mapget/model/stream.h"
#include "simfil/model/nodes.h"
#include "visualization.h"
#include "parser.h"
#include "style.h"
#include "style-authoring.h"
#include "testdataprovider.h"
#include "inspection.h"
#include "geometry.h"
#include "layer.h"
#include "simfil/exception-handler.h"
#include "simfil/simfil.h"

#include "mapget/log.h"

using namespace erdblick;
namespace em = emscripten;

namespace
{

/**
 * Check for memory leaks -
 * see https://emscripten.org/docs/debugging/Sanitizers.html#memory-leaks
 */
void reportMemoryLeaks() {
#if defined(__has_feature)
#if __has_feature(address_sanitizer)
    std::cout << "Running __lsan_do_recoverable_leak_check." << std::endl;
    __lsan_do_recoverable_leak_check();
#endif
#endif
}

/**
 * DisableLeakCheck -
 * see https://emscripten.org/docs/debugging/Sanitizers.html#memory-leaks
 */
void disableLeakCheck() {
#if defined(__has_feature)
#if __has_feature(address_sanitizer)
    std::cout << "Running __lsan_disable." << std::endl;
    __lsan_disable();
#endif
#endif
}

/**
 * Enable leak check -
 * see https://emscripten.org/docs/debugging/Sanitizers.html#memory-leaks
 */
void enableLeakCheck() {
#if defined(__has_feature)
#if __has_feature(address_sanitizer)
    std::cout << "Running __lsan_enable." << std::endl;
    __lsan_enable();
#endif
#endif
}

/**
 * Memory debug utilities -
 * see https://github.com/emscripten-core/emscripten/blob/main/test/core/test_mallinfo.c.
 */
size_t getTotalMemory() {
    return (size_t)EM_ASM_PTR(return HEAP8.length);
}

/** Same link as above. */
size_t getFreeMemory() {
    struct mallinfo i = mallinfo();
    uintptr_t totalMemory = getTotalMemory();
    uintptr_t dynamicTop = (uintptr_t)sbrk(0);
    return totalMemory - dynamicTop + i.fordblks;
}

/** Report whether the parsed tile exposes a tile-level GLB attachment. */
bool tileFeatureLayerHasGlbAttachment(TileFeatureLayer const& tile)
{
    return tile.hasGlbAttachment();
}

/** Return the attachment name for a tile-level GLB, or an empty string when absent. */
std::string tileFeatureLayerGlbAttachmentName(TileFeatureLayer const& tile)
{
    return tile.glbAttachmentName();
}

/**
 * WGS84 Viewport Descriptor, which may be used with the
 * `getTileIds` function below.
 */
struct Viewport {
    double south = .0;       // The southern boundary of the viewport (degrees).
    double west = .0;        // The western boundary of the viewport (degrees).
    double width = .0;       // The width of the viewport (degrees).
    double height = .0;      // The height of the viewport (degrees).
    double camPosLon = .0;   // The longitude of the camera position (degrees).
    double camPosLat = .0;   // The latitude of the camera position (degrees).
    double orientation = .0; // The compass orientation of the camera (radians).
};

namespace {

constexpr int MAX_TILE_RESULT_LIMIT = 1 << 20;
constexpr double PI = 3.14159265358979323846;
constexpr double RADIANS_TO_DEGREES = 180.0 / PI;
constexpr double DECK_DEFAULT_CAMERA_ALTITUDE = 1.5;
const double CANONICAL_CAMERA_VERTICAL_FOV_RADIANS =
    2.0 * std::atan(0.5 / DECK_DEFAULT_CAMERA_ALTITUDE);
constexpr double CANONICAL_CAMERA_ASPECT_RATIO = 16.0 / 9.0;
constexpr double EARTH_RADIUS_METERS = 6378137.0;
constexpr double WEB_MERCATOR_MAX_LATITUDE = 85.05112878;

/** Wrap longitudes into the canonical `[-180, 180)` interval expected by mapget tiles. */
double normalizeLongitude(double longitude)
{
    longitude = std::fmod(longitude + 180.0, 360.0);
    if (longitude < 0.0)
        longitude += 360.0;
    return longitude - 180.0;
}

/** Validate that viewport inputs are finite and within plausible geographic bounds. */
bool isFiniteViewport(Viewport const& viewport)
{
    return std::isfinite(viewport.south) &&
        std::isfinite(viewport.west) &&
        std::isfinite(viewport.width) &&
        std::isfinite(viewport.height) &&
        std::isfinite(viewport.camPosLon) &&
        std::isfinite(viewport.camPosLat) &&
        std::isfinite(viewport.orientation) &&
        viewport.width >= 0.0 &&
        viewport.width <= 360.0 &&
        viewport.height >= 0.0 &&
        viewport.height <= 180.0;
}

/**
 * Build a deterministic viewport used for zoom and style-LOD policy decisions.
 *
 * The synthetic camera sits at the equator, points straight down, and only varies by altitude.
 */
Viewport canonicalViewportForAltitude(double altitudeMeters)
{
    const auto safeAltitude = std::max(1.0, altitudeMeters);
    const auto visibleHeightMeters = 2.0 * safeAltitude * glm::tan(CANONICAL_CAMERA_VERTICAL_FOV_RADIANS * 0.5);
    const auto visibleWidthMeters = visibleHeightMeters * CANONICAL_CAMERA_ASPECT_RATIO;
    const auto heightDegrees = std::min(
        WEB_MERCATOR_MAX_LATITUDE * 2.0,
        visibleHeightMeters / EARTH_RADIUS_METERS * RADIANS_TO_DEGREES);
    const auto widthDegrees = std::min(
        360.0,
        visibleWidthMeters / EARTH_RADIUS_METERS * RADIANS_TO_DEGREES);
    return {
        -.5 * heightDegrees,
        -.5 * widthDegrees,
        widthDegrees,
        heightDegrees,
        .0,
        .0,
        .0
    };
}

}

/**
 * Gets the prioritized list of tile IDs for a given viewport, zoom level, and tile limit.
 *
 * This function takes a viewport, a zoom level, and a tile limit, and returns an array of tile IDs
 * that are visible in the viewport, prioritized by radial distance from the camera position.
 *
 * The function first extracts the viewport properties and creates an Axis-Aligned Bounding Box (AABB)
 * from the viewport boundaries. If the number of tile IDs in the AABB at the given zoom level exceeds
 * the specified limit, a new AABB is created from the camera position and tile limit.
 *
 * The function then populates a vector of prioritized tile IDs by calculating the radial distance
 * from the camera position to the center of each tile in the AABB. The tile IDs are then sorted by
 * their radial distance, and the sorted array is converted to an emscripten value to be returned.
 * Duplicate tile IDs are removed from the array before it is returned.
 *
 * @param viewport The viewport descriptor for which tile ids are needed.
 * @param level The zoom level for which to get the tile IDs.
 * @param limit The maximum number of tile IDs to return.
 *
 * @return An emscripten value representing an array of prioritized tile IDs.
 */
em::val getTileIds(Viewport const& vp, int level, int limit)
{
    if (!isFiniteViewport(vp) || level < 0 || level > 62 || limit <= 0 || limit > MAX_TILE_RESULT_LIMIT)
        return em::val::array();

    auto west = normalizeLongitude(vp.west);
    auto camPosLon = normalizeLongitude(vp.camPosLon);
    Wgs84AABB aabb(Wgs84Point{west, vp.south, .0}, {vp.width, vp.height});
    if (aabb.numTileIds(level) > limit)
        // Create a size-limited AABB from the tile limit.
        aabb = Wgs84AABB::fromCenterAndTileLimit(Wgs84Point{camPosLon, vp.camPosLat, .0}, limit, level);

    std::vector<std::pair<mapget::TileId, float>> prioritizedTileIds;
    prioritizedTileIds.reserve(limit);
    aabb.tileIdsWithPriority(
        level,
        prioritizedTileIds,
        Wgs84AABB::radialDistancePrioFn({camPosLon, vp.camPosLat}, vp.orientation));

    std::sort(
        prioritizedTileIds.begin(),
        prioritizedTileIds.end(),
        [](auto const& l, auto const& r)
        {
            if (l.second != r.second)
                return l.second < r.second;
            return l.first.value() < r.first.value();
        });

    em::val resultArray = em::val::array();
    std::optional<int32_t> prevTileId;
    for (const auto& tileId : prioritizedTileIds) {
        if (prevTileId && tileId.first.value() == *prevTileId)
            continue;
        resultArray.call<void>("push", tileId.first.value());
        prevTileId = tileId.first.value();
    }

    return resultArray;
}

/** Count visible tiles for the provided viewport without materializing the prioritized id list. */
uint32_t getNumTileIds(Viewport const& vp, int level) {
    if (!isFiniteViewport(vp) || level < 0 || level > 62)
        return 0;
    Wgs84AABB aabb(Wgs84Point{normalizeLongitude(vp.west), vp.south, .0}, {vp.width, vp.height});
    return aabb.numTileIds(level);
}

/**
 * Count visible tiles without requiring Embind to construct a temporary Viewport value object.
 *
 * This scalar boundary is useful in high-frequency UI paths which already need only the
 * viewport bounds. It also avoids coupling those paths to the lifetime machinery of the
 * larger Viewport value binding.
 */
uint32_t getNumTileIdsForBounds(double south, double west, double width, double height, int level) {
    Viewport viewport{
        .south = south,
        .west = west,
        .width = width,
        .height = height
    };
    return getNumTileIds(viewport, level);
}

/**
 * Returns the tile count for a deterministic canonical camera used for style-LOD decisions.
 *
 * The canonical camera is fixed at the equator, points straight down, and explicitly uses
 * deck.gl's default 1.5-altitude lens (approximately 36.87 degrees) with a 16:9 aspect ratio.
 * Only the physical altitude varies.
 */
uint32_t getNumTileIdsForCanonicalCamera(double altitudeMeters, int level)
{
    if (!std::isfinite(altitudeMeters) || altitudeMeters < 0.0 || level < 0 || level > 62)
        return 0;
    return getNumTileIds(canonicalViewportForAltitude(altitudeMeters), level);
}

/** Evaluate the same camera-relative tile priority function used by `getTileIds()`. */
double getTilePriorityById(Viewport const& vp, int32_t tileId) {
    if (!isFiniteViewport(vp))
        return 0.0;
    return Wgs84AABB::radialDistancePrioFn(
        {normalizeLongitude(vp.camPosLon), vp.camPosLat},
        vp.orientation)(mapget::TileId::fromValue(tileId));
}

/** Get the center position for a mapget tile id in WGS84. */
mapget::Point getTilePosition(int32_t tileIdValue) {
    return mapget::Point(mapget::TileId::fromValue(tileIdValue).centerWgs84());
}

/** Get the level for a mapget tile id. */
uint16_t getTileLevel(int32_t tileIdValue) {
    return static_cast<uint16_t>(mapget::TileId::fromValue(tileIdValue).level());
}

/** Get the tile ID for the given level and position. */
int32_t getTileIdFromPosition(double longitude, double latitude, uint16_t level) {
    return mapget::TileId::fromWgs84(longitude, latitude, level).value();
}

/** Get the bounding box for a mapget tile id in WGS84. */
em::val getTileBox(int32_t tileIdValue) {
    auto tid = mapget::TileId::fromValue(tileIdValue);
    auto sw = mapget::Point(tid.southWestWgs84());
    auto ne = mapget::Point(tid.northEastWgs84());
    return *JsValue::List({
        JsValue(sw.x),
        JsValue(sw.y),
        JsValue(ne.x),
        JsValue(ne.y)
    });
}

/**
 * Get the bounding box for a mapget corner tile id in WGS84.
 * A corner tile box is the original tile box, shifted by half
 * the width and height on both axes, so it sits squarely at
 * the intersection point of four tiles.
 */
em::val getCornerTileBox(int32_t tileIdValue) {
    auto tid = mapget::TileId::fromValue(tileIdValue);
    auto halfSize = mapget::Point(tid.wgs84Size()) * mapget::Point(.5, -.5);
    auto sw = mapget::Point(tid.southWestWgs84()) + halfSize;
    auto ne = mapget::Point(tid.northEastWgs84()) + halfSize;
    return *JsValue::List({
        JsValue(sw.x),
        JsValue(sw.y),
        JsValue(ne.x),
        JsValue(ne.y)
    });
}

/** Resolve the geometry feature focus helpers should use for one feature. */
mapget::model_ptr<mapget::Geometry> preferredFeatureGeometry(mapget::model_ptr<mapget::Feature>& feature)
{
    mapget::model_ptr<mapget::Geometry> result;
    if (auto geometryCollection = feature->geomOrNull()) {
        geometryCollection->forEachGeometry(
            [&result](auto&& geometry)
            {
                result = geometry;
                return false;
            });
    }
    return result;
}

/** Compute the WGS84 center of one feature, including AABB/GLTF bounds geometries. */
mapget::Point preferredFeatureCenter(mapget::model_ptr<mapget::Feature>& feature)
{
    auto geometry = preferredFeatureGeometry(feature);
    if (!geometry) {
        return {};
    }

    switch (geometry->geomType()) {
    case mapget::GeomType::AABB: {
        auto const origin = geometry->aabbOrigin();
        auto const size = geometry->aabbSize();
        return {origin.x + size.x * 0.5, origin.y + size.y * 0.5, origin.z + size.z * 0.5};
    }
    case mapget::GeomType::GltfNodeIndex: {
        auto const origin = geometry->gltfNodeAabbOrigin();
        auto const size = geometry->gltfNodeAabbSize();
        return {origin.x + size.x * 0.5, origin.y + size.y * 0.5, origin.z + size.z * 0.5};
    }
    default:
        return geometryCenter(geometry->toSelfContained());
    }
}

/** Return one corner of the feature bounds for bounding-sphere style camera framing. */
mapget::Point preferredFeatureBoundingRadiusEndPoint(mapget::model_ptr<mapget::Feature>& feature)
{
    auto geometry = preferredFeatureGeometry(feature);
    if (!geometry) {
        return {};
    }

    switch (geometry->geomType()) {
    case mapget::GeomType::AABB: {
        auto const origin = geometry->aabbOrigin();
        auto const size = geometry->aabbSize();
        return {origin.x + size.x, origin.y + size.y, origin.z + size.z};
    }
    case mapget::GeomType::GltfNodeIndex: {
        auto const origin = geometry->gltfNodeAabbOrigin();
        auto const size = geometry->gltfNodeAabbSize();
        return {origin.x + size.x, origin.y + size.y, origin.z + size.z};
    }
    default:
        return boundingRadiusEndPoint(geometry->toSelfContained());
    }
}

/**
 * Get the neighbor for a mapget tile id. Tile row will be clamped to [0, maxForLevel],
 * so a positive/negative wraparound is not possible. The tile id column will wrap at the
 * antimeridian.
 */
int32_t getTileNeighbor(int32_t tileIdValue, int32_t offsetX, int32_t offsetY) {
    return mapget::TileId::fromValue(tileIdValue).neighbour(offsetX, offsetY).value();
}

/** Get the full string key of a map tile feature layer. */
std::string getTileFeatureLayerKey(std::string const& mapId, std::string const& layerId, int32_t tileId) {
    return mapget::MapTileKey(mapget::LayerType::Features, mapId, layerId, mapget::TileId::fromValue(tileId)).toString();
}

/** Get the full string key of a map SourceData layer. */
std::string getSourceDataLayerKey(std::string const& mapId, std::string const& layerId, int32_t tileId) {
    const auto packedTileId = tileId == 0
        ? mapget::TileId()
        : mapget::TileId::fromValue(tileId);
    return mapget::MapTileKey(mapget::LayerType::SourceData, mapId, layerId, packedTileId).toString();
}

/** Create a MapTileKey string through mapget's serializer from URL/state components. */
std::string createMapTileKey(
    std::string const& layerType,
    std::string const& mapId,
    std::string const& layerId,
    std::string const& tileId)
{
    auto const escapedKey =
        layerType + ":" +
        mapget::escapeIdentifierComponent(mapId) + ":" +
        mapget::escapeIdentifierComponent(layerId) + ":" +
        tileId;
    return mapget::MapTileKey(escapedKey).toString();
}

/** Get mapId, layerId, and tileId of a MapTileKey. */
NativeJsValue parseMapTileKey(std::string const& key) {
    auto tileKey = mapget::MapTileKey(key);
    return *JsValue::List({
        JsValue(tileKey.mapId_),
        JsValue(tileKey.layerId_),
        JsValue(tileKey.partitionId_.value())
    });
}

/** Get mapId, layerId, and lossless tagged partition identity of a MapPartitionKey. */
NativeJsValue parseMapPartitionKey(std::string const& key) {
    auto partitionKey = mapget::MapPartitionKey(key);
    return *JsValue::List({
        JsValue(partitionKey.mapId_),
        JsValue(partitionKey.layerId_),
        JsValue::fromPartition(partitionKey.partitionId_)
    });
}

/** Create a test tile over New York. */
void generateTestTile(SharedUint8Array& output, TileLayerParser& parser) {
    auto tile = TestDataProvider(parser).getTestLayer(-74.0060, 40.7128, 9);
    std::stringstream blob;
    tile->write(blob);
    output.writeToArray(blob.str());
}

/** Create a test style. */
FeatureLayerStyle generateTestStyle() {
    return TestDataProvider::style();
}


/** Demangle a C++ type name. */
std::string demangle(const char* name) {
    int status = -4; // some arbitrary value to eliminate the compiler warning
    // enable c++11 by passing the flag -std=c++11 to g++
    std::unique_ptr<char, void(*)(void*)> res {
        abi::__cxa_demangle(name, NULL, NULL, &status),
        std::free
    };
    return (status==0) ? res.get() : name ;
}

/**
 * Merge multiple simfil diagnostics buffers into a single diagnostics object
 * and return the final diagnostics message objects.
 */
em::val simfilGetDiagnostics(const std::string& query, em::val const& ndiagnosticsList) {
    /** Expose a `std::vector<uint8_t>` as an input stream without copying it again. */
    struct Uint8StreamBuffer : public std::streambuf {
        Uint8StreamBuffer(std::vector<std::uint8_t>& buf) {
            auto begin = reinterpret_cast<char*>(buf.data());
            setg(begin, begin, begin + buf.size());
        }
    };

    auto diagnostics = JsValue(ndiagnosticsList);
    simfil::Diagnostics merged;

    const auto length = diagnostics["length"].as<std::size_t>();
    for (auto i = 0; i < length; ++i) {
        auto buffer = diagnostics.at(i).toUint8Array();

        Uint8StreamBuffer streamBuffer(buffer);
        std::istream stream(&streamBuffer);

        simfil::Diagnostics item;
        if (!item.read(stream)) {
            return JsValue::Dict({
                {"error", JsValue("Read error")},
            }).value_;
        } else {
            merged.append(item);
        }
    }

    auto messages = simfil::diagnostics(merged);
    if (!messages) {
        return JsValue::Dict({
            {"error", JsValue(messages.error().message)}
        }).value_;
    }

    auto result = JsValue::List();
    for (const auto& msg : *messages) {
        auto fixValue = JsValue::Undefined();
        if (msg.fix)
            fixValue = JsValue(*msg.fix);

        auto location = JsValue::Dict({
            {"offset", JsValue(msg.location.offset)},
            {"size", JsValue(msg.location.size)},
        });

        result.push(JsValue::Dict({
            {"query", JsValue(query)},
            {"message", JsValue(msg.message)},
            {"location", location},
            {"fix", fixValue},
        }));
    }
    return std::move(*result);
}

/** Register the JS callback that receives translated WASM exception type/message pairs. */
void setExceptionHandler(em::val handler) {
    simfil::ThrowHandler::instance().set([handler](auto&& type, auto&& message){
        handler(demangle(type.c_str()), message);
    });
}

/**
 * Check an omnibar draft without schema rewriting or query execution.
 * Simfil returns compilation errors as values. Invalid drafts are normal while
 * typing, so return their message instead of throwing across the WASM boundary.
 * An empty message means that the draft parses successfully.
 */
std::string simfilQueryError(const std::string& query)
{
    auto env = mapget::makeEnvironment(simfil::Environment::WithNewStringCache);
    auto result = simfil::compile(
        *env,
        query,
        simfil::CompileOptions{.any = false, .rewriteMode = simfil::RewriteMode::None});
    return result ? std::string{} : result.error().message;
}

uint16_t tileLayerStreamProtocolMajor()
{
    return mapget::TileLayerStream::
        CurrentProtocolVersion.major_;
}

uint16_t tileLayerStreamProtocolMinor()
{
    return mapget::TileLayerStream::
        CurrentProtocolVersion.minor_;
}

}

EMSCRIPTEN_BINDINGS(erdblick)
{
    em::function("styleAuthoringSchemaJson", &styleAuthoringSchemaJson);
    // Activate this to see a lot more output from the WASM lib.
    // mapget::log().set_level(spdlog::level::debug);

    ////////// LayerType
    em::enum_<mapget::LayerType>("LayerType")
        .value("FEATURES", mapget::LayerType::Features)
        .value("HEIGHTMAP", mapget::LayerType::Heightmap)
        .value("ORTHOiMAGE", mapget::LayerType::OrthoImage)
        .value("GLTF", mapget::LayerType::GLTF)
        .value("SOURCEDATA", mapget::LayerType::SourceData);

    ////////// ValueType
    em::enum_<InspectionConverter::ValueType>("ValueType")
        .value("NULL", InspectionConverter::ValueType::Null)
        .value("NUMBER", InspectionConverter::ValueType::Number)
        .value("STRING", InspectionConverter::ValueType::String)
        .value("BOOLEAN", InspectionConverter::ValueType::Boolean)
        .value("FEATUREID", InspectionConverter::ValueType::FeatureId)
        .value("SECTION", InspectionConverter::ValueType::Section)
        .value("ARRAY", InspectionConverter::ValueType::ArrayBit);

    ////////// SharedUint8Array
    em::class_<SharedUint8Array>("SharedUint8Array")
        .constructor()
        .constructor<uint32_t>()
        .function("getSize", &SharedUint8Array::getSize)
        .function("getPointer", &SharedUint8Array::getPointer);

    ////////// Browser-owned drawing models; no service or HTTP dependency.
    em::class_<DrawingSource>("DrawingSource")
        .constructor<std::string>()
        .function("replace", &DrawingSource::replace)
        .function("preview", &DrawingSource::preview)
        .function("rows", &DrawingSource::rows)
        .function("describe", &DrawingSource::describe)
        .function("source", &DrawingSource::source)
        .function("exportGeoJson", &DrawingSource::exportGeoJson)
        .function("checkpoint", &DrawingSource::checkpoint)
        .function("restore", &DrawingSource::restore)
        .function("editDescription", &DrawingSource::editDescription)
        .function("editObjects", &DrawingSource::editObjects)
        .function("stage", &DrawingSource::stage)
        .function("commitStage", &DrawingSource::commitStage)
        .function("cancelStage", &DrawingSource::cancelStage)
        .function("object", &DrawingSource::object)
        .function("branch", &DrawingSource::branch)
        .function("append", &DrawingSource::append)
        .function("join", &DrawingSource::join)
        .function("schema", &DrawingSource::schema)
        .function("dictionary", &DrawingSource::dictionary)
        .function("filter", &DrawingSource::filter)
        .function("snapshot", &DrawingSource::snapshot);
    em::function("drawingDistance", &drawingDistance);
    em::function("drawingFormatJson", &drawingFormatJson);
    em::function("drawingCoordinatesToGeoJson", &drawingCoordinatesToGeoJson);
    em::function("drawingToOrdinary", &drawingToOrdinary);
    em::function("drawingEvaluate", &drawingEvaluate);
    em::function("drawingPointDistance", &drawingPointDistance);
    em::function("drawingPlane", &drawingPlane);
    em::function("drawingToolGeoJson", &drawingToolGeoJson);
    em::function("drawingMetrics", &drawingMetrics);
    em::function("drawingSnap", &drawingSnap);

    ////////// Point
    em::value_object<mapget::Point>("Point")
        .field("x", &mapget::Point::x)
        .field("y", &mapget::Point::y)
        .field("z", &mapget::Point::z);

    ////////// Viewport
    em::value_object<Viewport>("Viewport")
        .field("south", &Viewport::south)
        .field("west", &Viewport::west)
        .field("width", &Viewport::width)
        .field("height", &Viewport::height)
        .field("camPosLon", &Viewport::camPosLon)
        .field("camPosLat", &Viewport::camPosLat)
        .field("orientation", &Viewport::orientation);

    ////////// FeatureStyleOptionType
    em::enum_<FeatureStyleOptionType>("FeatureStyleOptionType")
        .value("Bool", FeatureStyleOptionType::Bool)
        .value("Color", FeatureStyleOptionType::Color)
        .value("String", FeatureStyleOptionType::String);

    ////////// StyleCategory
    em::enum_<StyleCategory>("StyleCategory")
        .value("Base", StyleCategory::Base)
        .value("Search", StyleCategory::Search);

    ////////// FeatureStyleOption
    em::value_object<FeatureStyleOption>("FeatureStyleOption")
        .field("label", &FeatureStyleOption::label_)
        .field("id", &FeatureStyleOption::id_)
        .field("type", &FeatureStyleOption::type_)
        .field("defaultValue", &FeatureStyleOption::defaultValue_) // Ensure correct binding/conversion for YAML::Node
        .field("description", &FeatureStyleOption::description_)
        .field("internal", &FeatureStyleOption::internal_)
        .field("restrictsPointRulesToSelection", &FeatureStyleOption::restrictsPointRulesToSelection_);

    ////////// FeatureStylePreset
    em::value_object<FeatureStylePresetValue>("FeatureStylePresetValue")
        .field("optionId", &FeatureStylePresetValue::optionId_)
        .field("value", &FeatureStylePresetValue::value_);
    em::register_vector<FeatureStylePresetValue>("FeatureStylePresetValues");
    em::value_object<FeatureStylePreset>("FeatureStylePreset")
        .field("id", &FeatureStylePreset::id_)
        .field("name", &FeatureStylePreset::name_)
        .field("values", &FeatureStylePreset::values_);

    ////////// FeatureLayerStyle
    em::register_vector<FeatureStyleOption>("FeatureStyleOptions");
    em::register_vector<FeatureStylePreset>("FeatureStylePresets");
    em::class_<FeatureLayerStyle>("FeatureLayerStyle").constructor<SharedUint8Array&>()
        .function("geometryDisplaySelectors", &FeatureLayerStyle::geometryDisplaySelectors)
        .function("options", &FeatureLayerStyle::options, em::allow_raw_pointers())
        .function("presets", &FeatureLayerStyle::presets, em::allow_raw_pointers())
        .function("isValid", &FeatureLayerStyle::isValid)
        .function("validationReport", &FeatureLayerStyle::validationReport)
        .function("name", &FeatureLayerStyle::name)
        .function("category", &FeatureLayerStyle::category)
        .function("hasLayerAffinity", &FeatureLayerStyle::hasLayerAffinity)
        .function("defaultEnabled", &FeatureLayerStyle::defaultEnabled)
        .function("lodForVisibleTileCount", &FeatureLayerStyle::lodForVisibleTileCount)
        .function("presentationLodForVisibleTileCount", &FeatureLayerStyle::presentationLodForVisibleTileCount)
        .function("hasRelationRules", &FeatureLayerStyle::hasRelationRules)
        .function("supportsHighlightMode", &FeatureLayerStyle::supportsHighlightMode)
        .function("supportsInteractionEffect", &FeatureLayerStyle::supportsInteractionEffect)
        .function("interactionEffect", &FeatureLayerStyle::interactionEffect);

    ////////// SourceDataAddressFormat
    em::enum_<mapget::TileSourceDataLayer::SourceDataAddressFormat>("SourceDataAddressFormat")
        .value("UNKNOWN", mapget::TileSourceDataLayer::SourceDataAddressFormat::Unknown)
        .value("BIT_RANGE", mapget::TileSourceDataLayer::SourceDataAddressFormat::BitRange);

    em::class_<IncomingInspection>("IncomingInspection")
        .constructor<std::string const&, std::string const&, std::string const&>()
        .function("addSnapshot", &IncomingInspection::addSnapshot)
        .function("inspectionModel", &IncomingInspection::inspectionModel);

    ////////// TileSourceDataLayer
    em::class_<TileSourceDataLayer>("TileSourceDataLayer")
        .function("addressFormat", &TileSourceDataLayer::addressFormat)
        .function("toJson", &TileSourceDataLayer::toJson)
        .function("toObject", &TileSourceDataLayer::toObject)
        .function("getError", &TileSourceDataLayer::getError);

    ////////// Feature
    using FeaturePtr = mapget::model_ptr<mapget::Feature>;
    em::class_<FeaturePtr>("Feature")
        .function(
            "isNull",
            std::function<bool(FeaturePtr& self)>(
                [](FeaturePtr& self) { return !self; }))
        .function(
            "id",
            std::function<std::string(FeaturePtr&)>(
                [](FeaturePtr& self) { return self->id()->toString(); }))
        .function(
            "geojson",
            std::function<std::string(FeaturePtr&)>(
                [](FeaturePtr& self) {
                    return self->toJson().dump(4); }))
        .function(
            "inspectionModel",
            std::function<em::val(FeaturePtr&)>(
                [](FeaturePtr& self) {
                    return *InspectionConverter().convert(self); }))
        .function(
            "inspectionModelAtShapePoint",
            std::function<em::val(FeaturePtr&, uint32_t, uint32_t, std::string const&)>(
                [](FeaturePtr& self, uint32_t geometry, uint32_t point, std::string const& sourceId) {
                    return *InspectionConverter().convertAtShapePoint(self, geometry, point, sourceId); }))
        .function(
            "shapePointGeometryName",
            std::function<std::string(FeaturePtr&, uint32_t)>(
                [](FeaturePtr& self, uint32_t ordinal) {
                    auto geometry = self->shapePoints(ordinal).geometry();
                    return geometry ? std::string(geometry->name().value_or("")) : std::string{};
                }))
        .function("geometryVertexPositions", std::function<em::val(FeaturePtr&, uint32_t)>(
            [](FeaturePtr& self, uint32_t ordinal) {
                return *InspectionConverter::geometryVertexPositions(self, ordinal);
            }))
        .function(
            "shapePointPosition",
            std::function<em::val(FeaturePtr&, uint32_t, uint32_t, std::string const&)>(
                [](FeaturePtr& self, uint32_t geometry, uint32_t point, std::string const& sourceId) {
                    return *InspectionConverter::shapePointPosition(self, geometry, point, sourceId); }))
        .function(
            "center",
            std::function<mapget::Point(FeaturePtr&)>(
                [](FeaturePtr& self){
                    return preferredFeatureCenter(self);
                }))
        .function(
            "boundingRadiusEndPoint",
            std::function<mapget::Point(FeaturePtr&)>(
                [](FeaturePtr& self){
                    return preferredFeatureBoundingRadiusEndPoint(self);
                }))
        .function(
            "getGeometryType",
            std::function<mapget::GeomType(FeaturePtr&)>(
                [](FeaturePtr& self){
                    return self->preferredGeometry().geomType_;
                }));

    ////////// GeomType
    em::enum_<mapget::GeomType>("GeomType")
        .value("Points", mapget::GeomType::Points)
        .value("Line", mapget::GeomType::Line)
        .value("Polygon", mapget::GeomType::Polygon)
        .value("Mesh", mapget::GeomType::Mesh)
        .value("AABB", mapget::GeomType::AABB)
        .value("GltfNodeIndex", mapget::GeomType::GltfNodeIndex);

    ////////// TileFeatureLayer
    em::class_<TileFeatureLayer>("TileFeatureLayer")
        .function("id", &TileFeatureLayer::id)
        .function("tileId", &TileFeatureLayer::tileId)
        .function("partition", &TileFeatureLayer::partition)
        .function("numFeatures", &TileFeatureLayer::numFeatures)
        .function("numVertices", &TileFeatureLayer::numVertices)
        .function("center", &TileFeatureLayer::center)
        .function("find", &TileFeatureLayer::find)
        .function("hasGlbAttachment", &tileFeatureLayerHasGlbAttachment)
        .function("glbAttachmentName", &tileFeatureLayerGlbAttachmentName)
        .function("featureIdByAddress", &TileFeatureLayer::featureIdByAddress)
        .function("featureByAddress", &TileFeatureLayer::featureByAddress)
        .function("findFeatureIndex", &TileFeatureLayer::findFeatureIndex);

    ////////// TileSubsetLayer
    em::class_<TileSubsetLayer>("TileSubsetLayer")
        .function("id", &TileSubsetLayer::id)
        .function("stringPoolId", &TileSubsetLayer::stringPoolId)
        .function("mapId", &TileSubsetLayer::mapId)
        .function("layerId", &TileSubsetLayer::layerId)
        .function("tileId", &TileSubsetLayer::tileId)
        .function("partition", &TileSubsetLayer::partition)
        .function("filterId", &TileSubsetLayer::filterId)
        .function("generation", &TileSubsetLayer::generation)
        .function("numChannels", &TileSubsetLayer::numChannels)
        .function("numEntries", &TileSubsetLayer::numEntries)
        .function("info", &TileSubsetLayer::info)
        .function("dependencies", &TileSubsetLayer::dependencies)
        .function("issues", &TileSubsetLayer::issues)
        .function("glbAttachmentName", &TileSubsetLayer::glbAttachmentName)
        .function("channelSchema", &TileSubsetLayer::channelSchema)
        .function("entryRange", &TileSubsetLayer::entryRange)
        .function("valueSummaries", &TileSubsetLayer::valueSummaries)
        .function("snapGeometry", &TileSubsetLayer::snapGeometry)
        .function("pointCloudPoint", &TileSubsetLayer::pointCloudPoint)
        .function("resolvePick", &TileSubsetLayer::resolvePick)
        .function("findPickReferences", &TileSubsetLayer::findPickReferences)
        .function("findShapePointPickReferences", &TileSubsetLayer::findShapePointPickReferences)
        .function("findShapePointSamplePickReferences", &TileSubsetLayer::findShapePointSamplePickReferences)
        .function("toJson", &TileSubsetLayer::toJson)
        .function("copyDiagnostics", &TileSubsetLayer::copyDiagnostics);

    ////////// Highlight Modes
    em::enum_<FeatureStyleRule::HighlightMode>("HighlightMode")
        .value("NO_HIGHLIGHT", FeatureStyleRule::NoHighlight)
        .value("HOVER_HIGHLIGHT", FeatureStyleRule::HoverHighlight)
        .value("SELECTION_HIGHLIGHT", FeatureStyleRule::SelectionHighlight);

    ////////// TileSubsetLayerRenderer
    em::class_<TileSubsetLayerRenderer>("TileSubsetLayerRenderer")
        .constructor<
            int,
            std::string,
            FeatureLayerStyle const&,
            int,
            int>()
        .function(
            "setCoordinateOrigin",
            &TileSubsetLayerRenderer::setCoordinateOrigin)
        .function(
            "setDigitizationDirection", &TileSubsetLayerRenderer::setDigitizationDirection)
        .function(
            "setLineSimplificationTolerance",
            &TileSubsetLayerRenderer::setLineSimplificationTolerance)
        .function("setPointCloudPolicy", &TileSubsetLayerRenderer::setPointCloudPolicy)
        .function("pointCloudDeliveredCount", &TileSubsetLayerRenderer::pointCloudDeliveredCount)
        .function("pointCloudRenderedCount", &TileSubsetLayerRenderer::pointCloudRenderedCount)
        .function(
            "configureGpuPacket",
            &TileSubsetLayerRenderer::configureGpuPacket)
        .function(
            "addGpuIconResource",
            &TileSubsetLayerRenderer::addGpuIconResource)
        .function(
            "addTileSubsetContribution",
            std::function<void(
                TileSubsetLayerRenderer&,
                TileSubsetLayer const&,
                uint32_t,
                uint32_t,
                uint32_t,
                uint32_t,
                uint32_t)>(
                [](TileSubsetLayerRenderer& self,
                   TileSubsetLayer const& tile,
                   uint32_t contributionKeyLow,
                   uint32_t contributionKeyHigh,
                   uint32_t contributionRevision,
                   uint32_t contributionSlot,
                   uint32_t contributionActivationToken)
                {
                    self.addTileSubsetContribution(
                        tile,
                        contributionKeyLow,
                        contributionKeyHigh,
                        contributionRevision,
                        contributionSlot,
                        contributionActivationToken);
                }))
        .function("run", &TileSubsetLayerRenderer::run)
        .function(
            "resetForNextTile",
            &TileSubsetLayerRenderer::resetForNextTile)
        .function(
            "renderBridgeResult",
            &TileSubsetLayerRenderer::renderBridgeResult)
        .function("renderPackets", &TileSubsetLayerRenderer::renderPackets)
        .function("vertexCount", &TileSubsetLayerRenderer::vertexCount);

    ////////// TileLayerMetadata
    em::value_object<TileLayerParser::TileLayerMetadata>("TileLayerMetadata")
        .field("id", &TileLayerParser::TileLayerMetadata::id)
        .field("stringPoolId", &TileLayerParser::TileLayerMetadata::stringPoolId)
        .field("sourceId", &TileLayerParser::TileLayerMetadata::sourceId)
        .field("mapName", &TileLayerParser::TileLayerMetadata::mapName)
        .field("layerName", &TileLayerParser::TileLayerMetadata::layerName)
        .field("partition", &TileLayerParser::TileLayerMetadata::partition)
        .field("tileId", &TileLayerParser::TileLayerMetadata::tileId)
        .field("legalInfo", &TileLayerParser::TileLayerMetadata::legalInfo)
        .field("error", &TileLayerParser::TileLayerMetadata::error)
        .field("warnings", &TileLayerParser::TileLayerMetadata::warnings)
        .field("numFeatures", &TileLayerParser::TileLayerMetadata::numFeatures)
        .field("conversionTimestampMs", &TileLayerParser::TileLayerMetadata::conversionTimestampMs)
        .field("ttlMs", &TileLayerParser::TileLayerMetadata::ttlMs)
        .field("scalarFields", &TileLayerParser::TileLayerMetadata::scalarFields);

    em::value_object<TileLayerParser::TileSubsetLayerMetadata>("TileSubsetLayerMetadata")
        .field("layer", &TileLayerParser::TileSubsetLayerMetadata::layer)
        .field("filterId", &TileLayerParser::TileSubsetLayerMetadata::filterId)
        .field("generation", &TileLayerParser::TileSubsetLayerMetadata::generation)
        .field("dependencies", &TileLayerParser::TileSubsetLayerMetadata::dependencies)
        .field("issues", &TileLayerParser::TileSubsetLayerMetadata::issues)
        .field(
            "glbAttachmentName",
            &TileLayerParser::TileSubsetLayerMetadata::glbAttachmentName);

    ////////// TileLayerParser
    em::class_<TileLayerParser>("TileLayerParser")
        .constructor<>()
        .function("installMapSchema", &TileLayerParser::installMapSchema)
        .function("featureTypes", &TileLayerParser::featureTypes)
        .function("setIncomingRelationHints", &TileLayerParser::setIncomingRelationHints)
        .function("setDataSourceInfo", &TileLayerParser::setDataSourceInfo)
        .function("applyDataSourceChanges", &TileLayerParser::applyDataSourceChanges)
        .function("getDataSourceInfo", &TileLayerParser::getDataSourceInfo)
        .function("getFieldDictOffsets", &TileLayerParser::getFieldDictOffsets)
        .function("getFieldDict", &TileLayerParser::getFieldDict)
        .function("addFieldDict", &TileLayerParser::addFieldDict)
        .function("readFieldDictUpdate", &TileLayerParser::readFieldDictUpdate)
        .function("readTileFeatureLayer", &TileLayerParser::readTileFeatureLayer)
        .function("hasIncomingRelations", &TileLayerParser::hasIncomingRelations)
        .function("readTileSourceDataLayer", &TileLayerParser::readTileSourceDataLayer)
        .function("readTileSubsetLayer", &TileLayerParser::readTileSubsetLayer)
        .function("readTileLayerMetadata", &TileLayerParser::readTileLayerMetadata)
        .function("readTileSubsetLayerMetadata", &TileLayerParser::readTileSubsetLayerMetadata)
        .function("completeSearchQuery", &TileLayerParser::completeSearchQuery)
        .function("isAttributeScopeSearchQuery", &TileLayerParser::isAttributeScopeSearchQuery)
        .function("getAttributeScopeForQuery", &TileLayerParser::getAttributeScopeForQuery)
        .function("getMapLayersForQuery", &TileLayerParser::getMapLayersForQuery)
        .function("normalizeSearchQuery", &TileLayerParser::normalizeSearchQuery)
        .function("prepareSearchQuery", &TileLayerParser::prepareSearchQuery)
        .function("searchStyleFieldsForQuery", &TileLayerParser::searchStyleFieldsForQuery)
        .function("planStyleFilter", &TileLayerParser::planStyleFilter)
        .function(
            "filterFeatureJumpTargets",
            std::function<NativeJsValue(TileLayerParser const&, std::string)>(
                [](TileLayerParser const& self, std::string input)
                {
                    auto result = self.filterFeatureJumpTargets(input);
                    auto convertedResult = JsValue::List();
                    for (auto const& r : result)
                        convertedResult.push(r.toJsValue());
                    return *convertedResult;
                }))
        .function("reset", &TileLayerParser::reset);

    ////////// Get simfil diagnostics messages from a list of diagnostics buffers
    em::function("simfilGetDiagnostics", &simfilGetDiagnostics);

    ////////// Authoritative mapget tile-stream protocol version
    em::function(
        "tileLayerStreamProtocolMajor",
        &tileLayerStreamProtocolMajor);
    em::function(
        "tileLayerStreamProtocolMinor",
        &tileLayerStreamProtocolMinor);

    ////////// Viewport TileID calculation
    em::function("getTileIds", &getTileIds);
    em::function("getNumTileIds", &getNumTileIds);
    em::function("getNumTileIdsForBounds", &getNumTileIdsForBounds);
    em::function("getNumTileIdsForCanonicalCamera", &getNumTileIdsForCanonicalCamera);
    em::function("getTilePriorityById", &getTilePriorityById);
    em::function("getTilePosition", &getTilePosition);
    em::function("getTileIdFromPosition", &getTileIdFromPosition);
    em::function("getTileBox", &getTileBox);
    em::function("getCornerTileBox", &getCornerTileBox);
    em::function("getTileLevel", &getTileLevel);

    ////////// Get/Parse full id of a TileFeatureLayer
    em::function("getTileFeatureLayerKey", &getTileFeatureLayerKey);
    em::function("getSourceDataLayerKey", &getSourceDataLayerKey);
    em::function("createMapTileKey", &createMapTileKey);
    em::function("parseMapTileKey", &parseMapTileKey);
    em::function("parseMapPartitionKey", &parseMapPartitionKey);

    ////////// Get tile id with vertical/horizontal offset
    em::function("getTileNeighbor", &getTileNeighbor);
    ////////// Get a test tile/style
    em::function("generateTestTile", &generateTestTile);
    em::function("generateTestStyle", &generateTestStyle);

    ////////// Set an exception handler
    em::function("setExceptionHandler", &setExceptionHandler);

    ////////// Validate SIMFIL query
    em::function("simfilQueryError", &simfilQueryError);

    ////////// Memory utilities
    em::function("getTotalMemory", &getTotalMemory);
    em::function("getFreeMemory", &getFreeMemory);
    em::function("reportMemoryLeaks", &reportMemoryLeaks);
    em::function("enableLeakCheck", &enableLeakCheck);
    em::function("disableLeakCheck", &disableLeakCheck);
}
