#pragma once

#include "buffer.h"
#include "mapget/model/featurelayer.h"
#include "mapget/model/featurelayer-filter.h"
#include <nlohmann/json.hpp>
#include <map>
#include <optional>
#include <memory>

namespace erdblick
{

struct DrawingShapeCache;

/** Retained physical segment evaluations; presentation detail never changes physical metrics. */
class DrawingShapeSession
{
public:
    DrawingShapeSession();
    ~DrawingShapeSession();
    /** Stage a new evaluation while sharing immutable samples with the accepted owner. */
    DrawingShapeSession(DrawingShapeSession const& other);
    /** Reuse unchanged exact geometry; presentation settings are applied independently. */
    std::shared_ptr<nlohmann::json const> accepted(nlohmann::json author, nlohmann::json const& ordinary,
                                                std::string const& basis = "physical");
    /** Bounded regression counters for the latest numerical evaluation. */
    nlohmann::json stats() const;
    /** Materialize marker chainage lazily from already integrated immutable segments. */
    nlohmann::json const& markerPaths() const;
    /** Evaluate changed segments and return bounded preview geometry without JSON serialization. */
    nlohmann::json evaluate(nlohmann::json author, nlohmann::json const& ordinary,
                            double toleranceMeters, bool tailOnly, bool visible = true, std::string const& measurementBasis = "physical");
    /** Release samples when the current input has too few controls to form a path. */
    void clear();
private:
    std::unique_ptr<DrawingShapeCache> cache_;
};

/** Browser-owned, transactional file document projected into one mapget object partition. */
class DrawingSource
{
public:
    /** Create a local datasource whose only source representation is GeoJSON. */
    explicit DrawingSource(std::string mapId);
    /** Validate a candidate completely before replacing the accepted source/model. */
    std::string replace(std::string const& source);
    /** Publish already evaluated transient geometry, bypassing the document import boundary. */
    std::string preview(std::string const& request);
    /** Return paged file-order rows, avoiding a full document copy for a virtual list. */
    std::string rows(uint32_t offset, uint32_t count) const;
    /** Return accepted revision, bounds, row count, and source metadata. */
    std::string describe() const;
    /** Return accepted file text, never mapget's GeoJSON export representation. */
    std::string source() const;
    /** Export compact controls, or materialize standard geometry from accepted native rows. */
    std::string exportGeoJson(bool completeGeometry) const;
    /** Retain session identities and the allocation watermark across a worker restart. */
    std::string checkpoint() const;
    /** Restore accepted text and identities into a fresh owner. */
    std::string restore(std::string const& source, std::string const& checkpoint);
    /** Update a feature property in GeoJSON while retaining native record identities. */
    std::string editDescription(std::string const& id, std::string const& description);
    /** Append a GeoJSON Point feature; clicked altitude defaults to zero meters. */
    std::string append(double longitude, double latitude, std::string const& description);
    /** Replace the joined polygon feature using selected point IDs in file order, or clear it. */
    std::string join(std::string const& ids);
    /** Apply one revision-checked atomic object batch, shared by UI and automation. */
    std::string editObjects(std::string const& request);
    /** Validate/materialize an edit without publishing it; cancellation can discard this candidate. */
    void stage(std::string const& request);
    /** Publish the prepared candidate only if the accepted revision is still its input revision. */
    std::string commitStage();
    /** Release a prepared candidate without changing accepted geometry or identities. */
    void cancelStage();
    /** Read one exact logical feature and its derived metrics without copying the document. */
    std::string object(std::string const& id, std::string const& measurementBasis = "physical") const;
    /** Page one semantic JSON branch, retaining exact leaf lexemes and bounded response size. */
    std::string branch(std::string const& request) const;
    /** Export the exact immutable schema used by the model. */
    void schema(SharedUint8Array& out) const;
    /** Export the current append-only field dictionary before dependent model bytes. */
    void dictionary(SharedUint8Array& out) const;
    /** Evaluate trusted browser-generated channels through mapget, including local point groups. */
    void filter(std::string const& request, SharedUint8Array& out) const;
    /** Export a destination-owned snapshot containing only the requested canonical feature IDs. */
    void snapshot(std::string const& ids, SharedUint8Array& out) const;
    /** Expose the accepted model for native integration tests and local consumers. */
    mapget::PartitionFeatureLayer::Ptr model() const { return model_; }

private:
    /** One immutable geometry payload shared by an accepted row and its staged replacement. */
    struct Derived {
        nlohmann::json key, presentation;
        std::shared_ptr<nlohmann::json const> shape;
        std::shared_ptr<DrawingShapeSession> session;
        mutable std::shared_ptr<DrawingShapeSession> groundSession;
        mutable std::shared_ptr<nlohmann::json const> ground;
        std::vector<mapget::Point> mesh;
        mutable std::vector<std::vector<mapget::Point>> edges;
        bool authored = false;
        size_t vertices = 0;
    };
    /** A feature owns source/display fields; sampled data belongs to its shared native payload. */
    struct Row {
        uint64_t id = 0;
        bool generatedJoin = false;
        bool recognized = false;
        std::shared_ptr<Derived> derived;
        nlohmann::json value, feature, properties, metrics;
        mutable nlohmann::json decorations, decorationSettings;
        std::string identity;
        nlohmann::json const& geometry() const { return derived->shape->at(derived->authored ? "geometry" : "presentationGeometry"); }
        nlohmann::json const& surface() const { static nlohmann::json const empty; return recognized ? derived->shape->at("surface") : empty; }
        nlohmann::json const& markerPaths() const { return derived->session ? derived->session->markerPaths() : derived->shape->at("markerPaths"); }
    };
    /** Cache only alternate metric presentation, once per accepted object revision. */
    nlohmann::json const& groundShape(Row const& row) const;
    /** Unpublished native transaction; accepted filters/reads keep using the previous model. */
    struct Prepared {
        uint32_t revision;
        uint64_t nextId;
        std::string text;
        std::vector<Row> rows;
        mapget::PartitionFeatureLayer::Ptr model;
        std::map<std::string, uint64_t> objects;
        std::map<std::string, std::vector<uint64_t>> previous;
        nlohmann::json stats;
    };
    /** Move a validated transaction into the accepted owner at its single commit point. */
    std::string publish(Prepared candidate);
    /** Adapt standard GeoJSON into inert properties and mapget-supported geometry components. */
    std::vector<Row> parseGeoJson(std::string const& text, std::string* compactSource, std::vector<uint64_t> const& identities, nlohmann::json& stats) const;
    /** Build and commit a candidate, with optional known row identities for structured edits. */
    std::string install(std::string const& text, std::vector<uint64_t> const& identities = {}, bool preservePreviousIds = false);
    /** Materialize sanitized geometry and ordinary property trees in a fresh destination model. */
    mapget::PartitionFeatureLayer::Ptr materialize(std::vector<Row> const& rows, nlohmann::json const& viewport = nullptr, bool sourceVertices = false) const;
    mapget::DataSourceInfo metadata_;
    std::shared_ptr<mapget::StringPool> strings_;
    mapget::PartitionFeatureLayer::Ptr model_;
    std::vector<Row> rows_;
    std::string source_;
    nlohmann::json evaluationStats_;
    uint32_t revision_ = 0;
    uint64_t nextId_ = 1;
    std::map<std::string, uint64_t> objectIdentities_;
    std::map<std::string, std::vector<uint64_t>> legacyIdentities_;
    std::optional<Prepared> prepared_;
    bool staging_ = false;
    DrawingShapeSession previewSession_;
    DrawingShapeSession previewGroundSession_;
};

/** Pretty-print valid JSON without changing tokens; report a bounded-output fallback. */
std::string drawingFormatJson(std::string const& text);
nlohmann::json drawingPolygonGeometry(nlohmann::json ring);
/** Rebuild visible interval markers from cached evaluated samples, without parsing or resampling source. */
nlohmann::json drawingMarkerDecorations(nlohmann::json const& paths, nlohmann::json const& author, nlohmann::json const& viewport = nullptr);
/** Numeric dependency key, independent of display units, labels and creation placement. */
nlohmann::json drawingShapeKey(nlohmann::json author, nlohmann::json const& ordinary, std::string const& basis = "physical");
/** Append the enabled aggregate measurements for one numeric basis. */
void appendDrawingTotals(nlohmann::json& tags, nlohmann::json const& metrics,
                         nlohmann::json const& display, std::string const& unit,
                         std::string const& prefix, bool helper);
/** Derive display values from an immutable numeric result. */
nlohmann::json drawingShapeDisplay(nlohmann::json const& value, nlohmann::json const& author, nlohmann::json const& paths = nullptr, nlohmann::json const& alternate = nullptr);
nlohmann::json evaluateDrawingShape(nlohmann::json author, nlohmann::json const& ordinary = nullptr, std::string const& measurementBasis = "physical");
/** Smooth freehand jitter and simplify controls within a captured physical error budget. */
nlohmann::json filterDrawingStroke(nlohmann::json author, double toleranceMeters);
/** Normalize XY controls and a repeated polygon closure in place; report whether source changed. */
bool normalizeDrawingControls(nlohmann::json& author);
/** Number of logical edges in an authored polyline/polygon with unique control vertices. */
size_t drawingPathSegmentCount(nlohmann::json const& author);
/** Native midpoint and endpoints of one logical edge, including polygon closure. */
nlohmann::json drawingPathSegment(nlohmann::json const& author, size_t index);
/** Recognize only supported native authoring versions and kinds, preserving unknown foreign data. */
bool hasDrawingAuthoring(nlohmann::json const& feature);
/** Bounded semantic coordinate/curve rows shared by Quick, helpers and action clients. */
nlohmann::json drawingControlPage(nlohmann::json const& feature, nlohmann::json const& request);
/** Bounded primary-object selection handles using the same semantic paths as control pages. */
nlohmann::json drawingControlHandles(nlohmann::json const& feature);
/** Edit control vertices/curves using the same physical/geodesic interpolation as evaluation. */
nlohmann::json editDrawingControls(nlohmann::json author, nlohmann::json const& operation);
/** Convert one edited document to ordinary GeoJSON while preserving exact property values. */
std::string drawingToOrdinary(std::string const& text);
std::string drawingEvaluate(std::string const& text);

/** Horizontal WGS84 ellipsoidal distance in meters; boundary arguments are longitude/latitude. */
double drawingDistance(double lon1, double lat1, double lon2, double lat2);
/** Physical chord exclusively for pointer spacing and duplicate suppression. */
double drawingPointDistance(double lon1, double lat1, double height1,
                            double lon2, double lat2, double height2);

/** Import-only coordinate codec; the returned GeoJSON replaces the coordinate text. */
std::string drawingCoordinatesToGeoJson(std::string const& text);
/** Produce styled GeoJSON geometry and labels for drawing tools and bounded live previews. */
std::string drawingToolGeoJson(std::string const& text, bool preview);
/** Ellipsoidal polygon area (square meters), perimeter, and three-point interior angle. */
std::string drawingMetrics(std::string const& points);
/** Common formatter for lengths and areas. Source coordinates and metrics stay in SI units. */
std::string drawingAngleLabel(double degrees);
std::string drawingMeasurementLabel(double value, std::string const& unit, bool area = false);

/** Snap the endpoint to the nearest 45-degree geodesic bearing while retaining distance. */
std::string drawingSnap(double lon1, double lat1, double lon2, double lat2);

}
