#pragma once

#include "mapget/model/geometry.h"
#include "mapget/model/pointcloud-sampler.h"
#include "simfil/model/nodes.h"
#include "simfil/overlay.h"
#include "yaml-cpp/yaml.h"

#include "color.h"

#include <array>
#include <cstdint>
#include <functional>
#include <limits>
#include <memory>
#include <optional>
#include <regex>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace erdblick
{

/**
 * SIMFIL evaluation callbacks bound to one model context. Reference callbacks
 * borrow context_ and take precedence over the std::function fallbacks; the
 * context and captured model data must remain valid during evaluation.
 */
struct BoundEvalFun
{
    using EvalRef = simfil::Value(*)(void*, std::string const&);
    using ReportIssueRef = void(*)(
        void*,
        std::string const&,
        std::string const&,
        std::string const&,
        uint32_t);

    std::function<simfil::Value(std::string const& expr)> eval_;
    std::function<void(
        std::string const& property,
        std::string const& expression,
        std::string const& message,
        uint32_t ruleIndex)> reportIssue_;
    void* context_ = nullptr;
    EvalRef evalRef_ = nullptr;
    ReportIssueRef reportIssueRef_ = nullptr;

    /**
     * Evaluate through the allocation-free callback reference first, then the
     * owning eval_ fallback; returns undefined when neither is configured.
     */
    [[nodiscard]] simfil::Value evaluate(std::string const& expression) const;

    /** Report a style issue through the configured reference or owning callback. */
    void reportIssue(
        std::string const& property,
        std::string const& expression,
        std::string const& message,
        uint32_t ruleIndex) const;

    /** Return whether either callback representation can report style issues. */
    [[nodiscard]] bool hasIssueReporter() const;
};

/**
 * Parsed representation of one YAML style rule.
 *
 * The rule keeps both literal values and expression-backed values so rendering
 * code can cheaply ask for the effective style in a concrete feature/attribute
 * context without reparsing YAML.
 */
class FeatureStyleRule
{
public:
    /**
     * Parse a rule from YAML and remember its index within the style sheet.
     * Requires stylesheet validation; malformed conversions/regexes may throw.
     */
    explicit FeatureStyleRule(YAML::Node const& yaml, uint32_t index=0);

    /**
     * Clone a rule, sharing relation helper styles. For nested styles, optionally
     * clear feature type/filter and branch state that should not propagate.
     */
    FeatureStyleRule(FeatureStyleRule const& other, bool resetNonInheritableAttrs=false);

    /** Selects the source object supplying a rule's presentation expressions. */
    enum Scope {
        Feature,
        Relation,
        Attribute,
        ShapePoint,
        ShapePointAttribute
    };

    /** Restricts the rule to the regular render pass or one of the highlight passes. */
    enum HighlightMode {
        NoHighlight,
        HoverHighlight,
        SelectionHighlight
    };

    static constexpr uint8_t kMinimumLod = 0U;
    static constexpr uint8_t kMaximumLod = 7U;

    /** Inclusive stylesheet-level range in which one top-level rule is active. */
    struct LodRange {
        uint8_t minimum = kMinimumLod;
        uint8_t maximum = kMaximumLod;
    };

    /** Describes whether polylines should receive directional arrow heads. */
    enum Arrow {
        NoArrow,
        ForwardArrow,
        BackwardArrow,
        DoubleArrow
    };

    /** Selects how a relation helper line chooses its endpoint positions. */
    enum class RelationLineGeometry {
        Centers,
        ConnectionStubs,
    };

    /** Unit system used by authored physical or screen-space lengths. */
    enum class LengthUnit {
        Meter,
        Pixel,
    };

    /** Deck TextLayer unit system used for authored label sizes. */
    enum class LabelSizeUnit : uint32_t {
        Pixel,
        Meter,
        Common,
    };

    /** Deck TextLayer horizontal anchor values. */
    enum class LabelTextAnchor : int32_t {
        Start = -1,
        Middle = 0,
        End = 1,
    };

    /** Deck TextLayer vertical baseline values. */
    enum class LabelAlignmentBaseline : int32_t {
        Top = -1,
        Center = 0,
        Bottom = 1,
    };

    /** Deck TextLayer wrapping strategy for labels with a maximum width. */
    enum class LabelWordBreak : uint32_t {
        BreakWord,
        BreakAll,
    };

    /** Backward-compatible name for the shared length unit contract. */
    using LateralOffsetUnit = LengthUnit;

    /** Selects a feature's function in semantic support/overlay ordering. */
    enum class ZIndexRole {
        None,
        Support,
        Overlay,
    };

    /** Describes how nested rule fragments are evaluated. */
    enum class BranchMode {
        None,
        FirstOf,
        AllOf
    };

    /** Static result metadata used for client-owned rule traversal. */
    struct MatchContext {
        std::string_view featureType;
        std::optional<std::string_view> relationName;
        std::optional<std::string_view> attributeName;
        std::optional<std::string_view> attributeLayer;
        std::optional<bool> hasValidity;
        // A shape-point row identifies exactly one original geometry. Its type
        // and optional name participate in selecting the matching branch.
        std::optional<mapget::GeomType> sourceGeometryType;
        std::optional<std::string_view> sourceGeometryName;
        /** Top-level rule that supplied the request channel's attribute-name and
         * layer regexes. Every decoded sample passed both. Children can further
         * restrict those samples using the projected occurrence name and layer. */
        FeatureStyleRule const* pointSeriesChannelRule = nullptr;
    };

    /**
     * Visit matching concrete leaves using metadata and projected scalars,
     * returning whether any callback ran. FirstOf stops at the first matching
     * child; AllOf visits all. Host filters use featureEvalFun when supplied,
     * while attribute filters use entryEvalFun. Scope, highlight mode, LOD and
     * geometry gates for geometry collections remain the caller's responsibility.
     */
    bool forEachMatchingRule(
        MatchContext const& context,
        BoundEvalFun const& entryEvalFun,
        std::function<void(FeatureStyleRule const&)> const& callback,
        BoundEvalFun const* featureEvalFun = nullptr) const;

    /** Visit concrete renderable branch leaves without gates; relation helper styles are not traversed. */
    void forEachConcreteRule(std::function<void(FeatureStyleRule const&)> const& callback) const;

    /** Assign stable render identities to concrete leaf rules in source order. */
    void assignRenderRuleIndices(uint32_t& nextRenderRuleIndex);

    /** Cheap type prefilter used before building a full evaluation context. */
    [[nodiscard]] bool maybeMatchesType(std::string_view typeId) const;

    /** Return this node's branch evaluation mode. */
    [[nodiscard]] BranchMode branchMode() const;

    /** Return nested branch rules. */
    [[nodiscard]] std::vector<FeatureStyleRule> const& subRules() const;

    /** Return the rule's target scope. */
    [[nodiscard]] Scope scope() const;

    /** Both point scopes draw at original geometry vertices and accept point-filter. */
    [[nodiscard]] bool isShapePointScope() const { return scope_ == ShapePoint || scope_ == ShapePointAttribute; }

    /** Report whether this rule participates in one highlight pass. */
    [[nodiscard]] bool supportsMode(HighlightMode mode) const;

    /** Return the bit mask of all highlight passes this rule participates in. */
    [[nodiscard]] uint32_t highlightModesMask() const;

    /** Return the inclusive LOD range in which this top-level rule participates. */
    [[nodiscard]] LodRange const& lodRange() const;

    /** Report whether this rule participates in one integer LOD. */
    [[nodiscard]] bool supportsLod(uint8_t lod) const;

    /**
     * Resolve the first integer LOD at which this concrete emitted entry is visible.
     * Ceils and clamps the expression to 0..7; absent or invalid results use zero.
     */
    [[nodiscard]] uint8_t minimumLod(BoundEvalFun const& evalFun) const;

    /** The view overlay uses the same source feature LOD gate as the geometry paint. */
    [[nodiscard]] std::string const& minimumLodExpression() const { return minimumLodExpression_; }

    /** Report whether geometry emitted by this rule may be selected in the UI. */
    [[nodiscard]] bool selectable() const;

    /** Check whether this rule can emit the given named geometry. */
    [[nodiscard]] bool supports(mapget::GeomType g, std::optional<std::string_view> geometryName = {}) const;

    /** Return the raw geometry-type bit mask used by `supports()`. */
    [[nodiscard]] uint32_t geometryTypesMask() const;

    /** Return this node's own mask or the union of descendant concrete masks. */
    [[nodiscard]] uint32_t effectiveGeometryTypesMask() const;

    /** Return the concrete semantic geometry name, or wildcard when absent. */
    [[nodiscard]] std::optional<std::string> const& geometryName() const;

    /** Return one common descendant geometry name, or wildcard on disagreement. */
    [[nodiscard]] std::optional<std::string> effectiveGeometryName() const;

    /** Return this node's host-feature filter expression. */
    [[nodiscard]] std::string const& filter() const;

    /** Return presentation expressions evaluated in this node's active context. */
    [[nodiscard]] std::vector<std::pair<std::string, std::string>> expressionUses() const;

    /**
     * Resolve the effective RGBA color from literal, expression or color-scale modes.
     * A failed scale without fallback returns nullopt; invalid expression results
     * use the literal color. Scale and string colors apply literal opacity, while
     * integer RGBA expressions retain their own alpha.
     */
    [[nodiscard]] std::optional<glm::fvec4> color(BoundEvalFun const& evalFun) const;

    /** Per-vertex stroke in the horizontal plane, relative to source digitization. */
    // Values are packed into the tangent instance consumed by the vertex and fragment shaders.
    enum class TangentMode : uint8_t { None = 0, Arrow = 1, EndArrow = 2, Bar = 3, Capped = 4 };
    struct PointTangent {
        TangentMode mode = TangentMode::None;
        double angle = 0.0;
        float length = 14.0F;
        float thickness = 2.0F;
        LengthUnit lengthUnit = LengthUnit::Pixel;
        LengthUnit thicknessUnit = LengthUnit::Pixel;
    };
    [[nodiscard]] PointTangent const& pointTangent() const { return tangent_; }
    [[nodiscard]] bool usesPointTangent() const { return usesPointTangent_; }
    [[nodiscard]] bool squareOutline() const { return squareOutline_; }

    /** Authoring, validation and projection planning use the same property vocabulary. */
    static std::vector<std::string> const& drawingExpressionProperties();
    bool hasDrawingExpressions() const { return !drawingExpressions_.empty(); }
    /** Resolve only authored bindings into a reusable per-renderer copy of this leaf. */
    void resolveDrawingProperties(BoundEvalFun const& eval, FeatureStyleRule& target) const;

    /** Report whether the rule explicitly overrides the base RGB tint. */
    [[nodiscard]] bool hasExplicitColor() const;

    /** Report whether the rule explicitly overrides opacity. */
    [[nodiscard]] bool hasExplicitOpacity() const;

    /** Return the configured line width or point radius basis value before per-entry width-scale overrides. */
    [[nodiscard]] float width() const;

    /** Resolve a width-scale override against projected entry values. */
    [[nodiscard]] float width(BoundEvalFun const& evalFun) const;

    /** Report whether emitted geometry should participate in depth testing. */
    [[nodiscard]] bool depthTest() const;

    /** Report whether surface triangles should receive restrained matte lighting. */
    [[nodiscard]] bool surfaceShading() const;

    /** Resolve the non-negative height in metres used to extrude polygon geometry. */
    [[nodiscard]] double polygonHeight(BoundEvalFun const& evalFun) const;

    /** Resolve the optional ordinal draw order used to separate coplanar geometry. */
    [[nodiscard]] std::optional<double> zIndex(BoundEvalFun const& evalFun) const;

    /** Hash the optional typed semantic ordering-group expression. */
    [[nodiscard]] std::optional<uint64_t> zIndexGroup(
        BoundEvalFun const& evalFun) const;

    /** Return the authored semantic ordering-group expression. */
    [[nodiscard]] std::string const& zIndexGroupExpression() const;

    /** Return whether this rule provides support geometry or a grouped overlay. */
    [[nodiscard]] ZIndexRole zIndexRole() const;

    /** Return the billboard override, or `std::nullopt` to use renderer defaults. */
    [[nodiscard]] std::optional<bool> const& billboard() const;

    /** Opt in to spatial point-cloud sampling; ordinary point rules stay exact. */
    [[nodiscard]] bool pointCloud() const { return pointCloud_; }

    /** Backend quota per source partition/channel. Zero requests exact delivery. */
    [[nodiscard]] uint32_t pointCloudMaxPoints() const { return pointCloudMaxPoints_; }

    /** Report whether geometry should be flattened onto the 2D/ground plane. */
    [[nodiscard]] bool flat() const;

    /** Report whether polyline rendering should use a dash pattern. */
    [[nodiscard]] bool isDashed() const;

    /** Return the authored length of each visible dash segment. */
    [[nodiscard]] float dashLength() const;

    /** Return the authored length of each gap between dash segments. */
    [[nodiscard]] float dashGap() const;

    /** Return whether dash and gap lengths are measured in metres or pixels. */
    [[nodiscard]] LengthUnit dashUnit() const;

    /** Return the parsed legacy color for "off" dash segments; current GPU rendering does not consume it. */
    [[nodiscard]] glm::fvec4 const& gapColor() const;

    /** Returns the parsed legacy dash-pattern integer; current rendering uses dash length/gap instead. */
    [[nodiscard]] int dashPattern() const;

    /** Resolve arrow direction, including optional expression-backed overrides. */
    [[nodiscard]] Arrow arrow(BoundEvalFun const& evalFun, Arrow viewDefault = NoArrow) const;

    /** Return a compile-time arrow mode, or no value when it depends on entry data. */
    [[nodiscard]] std::optional<Arrow> constantArrow(Arrow viewDefault = NoArrow) const;

    /** Returns the parsed legacy outline color; label outlines use their separate label fields. */
    [[nodiscard]] glm::fvec4 const& outlineColor() const;

    /** Returns the parsed legacy outline width; current GPU rendering does not consume it. */
    [[nodiscard]] float outlineWidth() const;

    /** Return the base local XYZ offset applied before slot-based stacking. */
    [[nodiscard]] glm::dvec3 const& offset() const;

    /** Return the per-slot local XYZ increment used for stacked rendering. */
    [[nodiscard]] glm::dvec3 const& offsetIncrement() const;

    /** Return whether lateral line offsets are world-space metres or screen pixels. */
    [[nodiscard]] LateralOffsetUnit lateralOffsetUnit() const;

    /** Return the optional point-merge grid cell size for feature aggregation. */
    [[nodiscard]] std::optional<glm::dvec3> const& pointMergeGridCellSize() const;

    /** Report whether the rule can resolve an icon URL. */
    [[nodiscard]] bool hasIconUrl() const;

    /** Resolve the icon URL, including expression-backed variants. */
    [[nodiscard]] std::string iconUrl(BoundEvalFun const& evalFun) const;

    /** Return the regex used to filter relation types, if any. */
    [[nodiscard]] std::optional<std::regex> const& relationType() const;

    /** Return the original relation-name regex transported to mapget. */
    [[nodiscard]] std::optional<std::string> const& relationTypePattern() const;

    /** Return the vertical offset used when drawing relation helper lines. */
    [[nodiscard]] float relationLineHeightOffset() const;

    /** Return how relation helper-line endpoints are selected. */
    [[nodiscard]] RelationLineGeometry relationLineGeometry() const;

    /** Return the optional style used for relation end markers. */
    [[nodiscard]] std::shared_ptr<FeatureStyleRule> relationLineEndMarkerStyle() const;

    /** Return the optional style recursively applied to relation source features. */
    [[nodiscard]] std::shared_ptr<FeatureStyleRule> relationSourceStyle() const;

    /** Return the optional style recursively applied to relation target features. */
    [[nodiscard]] std::shared_ptr<FeatureStyleRule> relationTargetStyle() const;

    /** Report whether recursive relation traversal is enabled for this rule. */
    [[nodiscard]] bool relationRecursive() const;

    /** Report whether opposite directed relations should be merged into one visualization. */
    [[nodiscard]] bool relationMergeTwoWay() const;

    /** Return the regex used to filter attribute types, if any. */
    [[nodiscard]] std::optional<std::regex> const& attributeType() const;

    /** Return the original attribute-name regex transported to mapget. */
    [[nodiscard]] std::optional<std::string> const& attributeTypePattern() const;

    /** Exact point-series output selected when an attribute declaration has several fields. */
    [[nodiscard]] auto const& attributePointSeriesField() const { return attributePointSeriesField_; }

    /** Boolean style option that moves this point rule from viewport coverage to selected hosts. */
    [[nodiscard]] auto const& selectedFeatureOption() const { return selectedFeatureOption_; }

    /** The optional predicate evaluated on an attribute occurrence or original vertex. */
    [[nodiscard]] std::optional<std::string> const& entryFilter() const;

    /** Return the regex used to filter attribute layer names, if any. */
    [[nodiscard]] std::optional<std::regex> const& attributeLayerType() const;

    /** Return the original attribute-layer regex transported to mapget. */
    [[nodiscard]] std::optional<std::string> const& attributeLayerTypePattern() const;

    /** Returns the validity-presence gate: true requires validity, false requires absence, nullopt accepts either. */
    [[nodiscard]] std::optional<bool> const& attributeValidityGeometry() const;

    /** Report whether this rule can emit a label. */
    [[nodiscard]] bool hasLabel() const;

    /** Return the CSS font-family value passed directly to Deck TextLayer. */
    [[nodiscard]] std::string const& labelFontFamily() const;

    /** Return the numeric CSS font weight passed directly to Deck TextLayer. */
    [[nodiscard]] uint32_t labelFontWeight() const;

    /** Return the label size consumed by Deck's `getSize` accessor. */
    [[nodiscard]] float labelSize() const;

    /** Return the layer-wide Deck text-size multiplier. */
    [[nodiscard]] float labelSizeScale() const;

    /** Return the Deck unit system used by label size. */
    [[nodiscard]] LabelSizeUnit labelSizeUnit() const;

    /** Return the minimum rendered label size in pixels. */
    [[nodiscard]] float labelSizeMinPixels() const;

    /** Return the maximum rendered label size in pixels. */
    [[nodiscard]] float labelSizeMaxPixels() const;

    /** Return the label rotation in degrees. */
    [[nodiscard]] float labelAngle() const;

    /** Return the label fill color. */
    [[nodiscard]] glm::fvec4 const& labelColor() const;

    /** Return the opacity multiplier applied to every label material color. */
    [[nodiscard]] float labelOpacity() const;

    /** Report whether overlapping labels should be hidden by Deck. */
    [[nodiscard]] bool labelCollision() const;

    /** Return the priority used when collision-filtered labels overlap. */
    [[nodiscard]] int32_t labelCollisionPriority() const;

    /** Return the label outline color. */
    [[nodiscard]] glm::fvec4 const& labelOutlineColor() const;

    /** Return the label outline width. */
    [[nodiscard]] float labelOutlineWidth() const;

    /** Report whether Deck should render a label background rectangle. */
    [[nodiscard]] bool labelBackground() const;

    /** Return the background fill color for labels. */
    [[nodiscard]] glm::fvec4 const& labelBackgroundColor() const;

    /** Return the background border color consumed by Deck's accessor. */
    [[nodiscard]] glm::fvec4 const& labelBorderColor() const;

    /** Return the background border width in pixels. */
    [[nodiscard]] float labelBorderWidth() const;

    /** Return Deck's four-value background padding. */
    [[nodiscard]] std::array<float, 4> const& labelBackgroundPadding() const;

    /** Return Deck's per-corner background radii. */
    [[nodiscard]] std::array<float, 4> const& labelBackgroundBorderRadius() const;

    /** Return Deck's horizontal text anchor. */
    [[nodiscard]] LabelTextAnchor labelTextAnchor() const;

    /** Return Deck's vertical alignment baseline. */
    [[nodiscard]] LabelAlignmentBaseline labelAlignmentBaseline() const;

    /** Return the raw label text expression, if one was configured. */
    [[nodiscard]] std::string const& labelTextExpression() const;

    /** Resolve the effective label text for the current evaluation context. */
    [[nodiscard]] std::string labelText(BoundEvalFun const& evalFun) const;

    /** Return an optional screen-space pixel offset for labels. */
    [[nodiscard]] std::optional<std::pair<float, float>> const& labelPixelOffset() const;

    /** Return Deck's unitless line-height multiplier. */
    [[nodiscard]] float labelLineHeight() const;

    /** Return Deck's wrapping strategy. */
    [[nodiscard]] LabelWordBreak labelWordBreak() const;

    /** Return Deck's text-width limit as a multiple of label size. */
    [[nodiscard]] float labelMaxWidth() const;

    /** Return the stable index of this rule inside its style sheet. */
    [[nodiscard]] uint32_t const& index() const;

    /** Return the stable renderer identity for this concrete rule. */
    [[nodiscard]] uint32_t renderIndex() const;

private:
    /** Parse all supported YAML keys into cached rule fields. */
    void parse(YAML::Node const& yaml);

    /** Map a geometry enum value to the bit used in `geometryTypes_`. */
    static inline uint32_t geomTypeBit(mapget::GeomType const& g) {
        return 1 << static_cast<std::underlying_type_t<mapget::GeomType>>(g);
    }

public:
    /** Dense integer lookup used by small enum-like categorical scales. */
    template<typename T>
    struct DenseIntegerScale {
        int64_t minimum = 0;
        std::vector<std::optional<T>> values;
    };

    /** Typed literal stop used by the Erdblick-only color-scale presentation. */
    struct ColorScaleStop {
        using Key = std::variant<bool, int64_t, double, std::string>;
        Key key;
        glm::fvec4 color;
        std::optional<double> numericKey;
    };

    struct ColorScale {
        enum class Mode { Linear, Categorical };
        Mode mode = Mode::Linear;
        std::string expression;
        std::vector<ColorScaleStop> stops;

        /**
         * Explicit raw-value colors precede ordinary interpolation. Presence
         * enables the current value's numeric-domain checks, even for an empty
         * list: deleting every override must still route sentinels to fallback.
         */
        std::optional<std::vector<ColorScaleStop>> specials;
        std::optional<glm::fvec4> fallback;
        std::optional<DenseIntegerScale<glm::fvec4>> denseIntegerStops;
    };

    struct WidthScaleStop {
        ColorScaleStop::Key key;
        float width = 0.0f;
        std::optional<double> numericKey;
    };

    struct WidthScale {
        ColorScale::Mode mode = ColorScale::Mode::Linear;
        std::string expression;
        std::vector<WidthScaleStop> stops;
        std::optional<float> fallback;
        std::optional<DenseIntegerScale<float>> denseIntegerStops;
    };

    /** Literal screen-space glow material for vector geometry. */
    struct Glow {
        glm::fvec4 color{0.0f, 0.0f, 0.0f, 1.0f};
        float radius = 0.0f;
        float opacity = 1.0f;
    };

    /** Return the optional screen-space glow attached to emitted geometry. */
    [[nodiscard]] std::optional<Glow> const& glow() const;

private:
    struct DrawingProperty {
        std::string key;
        using ReadLiteral = std::function<void(FeatureStyleRule&, YAML::Node const&)>;
        ReadLiteral readLiteral;
        std::function<bool(FeatureStyleRule&, FeatureStyleRule const&, simfil::Value const&)> assign;
        // A renderer accessor can consume a projection lazily (e.g. label text or
        // a typed z-index group). The planner and YAML parser still use this table.
        std::string FeatureStyleRule::* expressionMember = nullptr;
    };
    static std::optional<Arrow> parseArrowMode(std::string_view spelling);
    static std::vector<DrawingProperty> const& drawingProperties();
    void parseDrawingProperties(YAML::Node const& yaml);
    std::vector<std::pair<size_t, std::string>> drawingExpressions_;
    PointTangent tangent_;
    bool usesPointTangent_ = false;
    bool squareOutline_ = false;

    Scope scope_ = Feature;
    uint32_t highlightModesMask_ = 1U << NoHighlight;
    LodRange lodRange_{};
    std::string minimumLodExpression_;
    bool selectable_ = true;
    uint32_t geometryTypes_ = 0;  // bitfield from GeomType enum
    std::optional<std::string> geometryName_;
    std::optional<std::string> exactType_;
    std::optional<std::regex> type_;
    std::string filter_;
    glm::fvec4 color_{.0, .0, .0, 1.};
    std::string colorExpression_;
    std::optional<ColorScale> colorScale_;
    bool hasExplicitColor_ = false;
    bool hasExplicitOpacity_ = false;
    float width_ = 1.;
    std::optional<WidthScale> widthScale_;
    std::optional<Glow> glow_;
    bool depthTest_ = true;
    bool surfaceShading_ = false;
    double polygonHeight_ = 0.0;
    std::string polygonHeightExpression_;
    std::optional<double> zIndex_;
    std::string zIndexExpression_;
    std::string zIndexGroupExpression_;
    ZIndexRole zIndexRole_ = ZIndexRole::None;
    std::optional<bool> billboard_;
    bool pointCloud_ = false;
    uint32_t pointCloudMaxPoints_ = mapget::DefaultPointCloudMaxPoints;
    bool flat_ = false;
    bool dashed_ = false;
    float dashLength_ = 16.0F;
    float dashGap_ = 16.0F;
    LengthUnit dashUnit_ = LengthUnit::Pixel;
    glm::fvec4 gapColor_{.0, .0, .0, 0.};
    int dashPattern_ = 255;
    std::optional<Arrow> arrow_;
    std::string arrowExpression_;
    glm::fvec4 outlineColor_{.0, .0, .0, .0};
    float outlineWidth_ = .0;
    glm::dvec3 offset_{.0, .0, .0};
    glm::dvec3 offsetIncrement_{.0, .0, .0};
    LengthUnit lateralOffsetUnit_ = LengthUnit::Meter;
    std::optional<glm::dvec3> pointMergeGridCellSize_;

    // Deck TextLayer properties. Accessor-backed values remain per label in
    // the GPU packet; layer-wide values participate in browser-side buckets.
    std::string labelFontFamily_ = "Monaco, monospace";
    uint32_t labelFontWeight_ = 400U;
    float labelSize_ = 32.0F;
    float labelSizeScale_ = 1.0F;
    LabelSizeUnit labelSizeUnit_ = LabelSizeUnit::Pixel;
    float labelSizeMinPixels_ = 0.0F;
    float labelSizeMaxPixels_ = std::numeric_limits<float>::max();
    float labelAngle_ = 0.0F;
    glm::fvec4 labelColor_{1., 1., 1., 1.};
    float labelOpacity_ = 1.0f;
    bool labelCollision_ = false;
    int32_t labelCollisionPriority_ = 0;
    glm::fvec4 labelOutlineColor_{.0, .0, .0, .1};
    float labelOutlineWidth_ = 0.0F;
    bool labelBackground_ = false;
    glm::fvec4 labelBackgroundColor_{1., 1., 1., 1.};
    glm::fvec4 labelBorderColor_{.0, .0, .0, 1.};
    float labelBorderWidth_ = 0.0F;
    std::array<float, 4> labelBackgroundPadding_{};
    std::array<float, 4> labelBackgroundBorderRadius_{};
    LabelTextAnchor labelTextAnchor_ = LabelTextAnchor::Middle;
    LabelAlignmentBaseline labelAlignmentBaseline_ =
        LabelAlignmentBaseline::Center;
    std::string labelTextExpression_;
    std::string labelText_;
    std::optional<std::pair<float, float>> labelPixelOffset_;
    float labelLineHeight_ = 1.0F;
    LabelWordBreak labelWordBreak_ = LabelWordBreak::BreakWord;
    float labelMaxWidth_ = -1.0F;

    std::string iconUrl_;
    std::string iconUrlExpression_;

    std::optional<std::regex> relationType_;
    std::optional<std::string> relationTypePattern_;
    float relationLineHeightOffset_ = 1.0; // Offset of the relation line over the center in m.
    RelationLineGeometry relationLineGeometry_ = RelationLineGeometry::Centers;
    std::shared_ptr<FeatureStyleRule> relationLineEndMarkerStyle_;
    std::shared_ptr<FeatureStyleRule> relationSourceStyle_;
    std::shared_ptr<FeatureStyleRule> relationTargetStyle_;
    bool relationRecursive_ = false;
    bool relationMergeTwoWay_ = false;

    std::optional<std::regex> attributeType_;
    std::optional<std::string> attributeTypePattern_;
    std::optional<std::string> attributePointSeriesField_;
    std::optional<std::string> selectedFeatureOption_;
    std::optional<std::string> entryFilter_;
    std::optional<std::regex> attributeLayerType_;
    std::optional<std::string> attributeLayerTypePattern_;
    std::optional<bool> attributeValidityGeometry_;
    BranchMode branchMode_ = BranchMode::None;
    std::vector<FeatureStyleRule> subRules_;

    // Source index of the top-level rule within the style sheet.
    uint32_t index_ = 0;
    // Renderer identity of this concrete leaf rule.
    uint32_t renderIndex_ = 0;
};

}
