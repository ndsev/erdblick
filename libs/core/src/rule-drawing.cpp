#include "erdblick/rule.h"

#include <algorithm>
#include <cmath>
#include <cctype>
#include <limits>
#include <type_traits>

namespace erdblick
{
namespace
{
using Value = simfil::Value;
using Type = simfil::ValueType;

/** Read a finite number without treating false, an empty result or a numeric-looking string as
 * zero. */
std::optional<double> number(Value const& value)
{
    if (value.isa(Type::Int))
        return static_cast<double>(value.as<Type::Int>());
    if (value.isa(Type::Float) && std::isfinite(value.as<Type::Float>()))
        return value.as<Type::Float>();
    return {};
}

auto numeric(
    double minimum = -std::numeric_limits<float>::max(),
    double maximum = std::numeric_limits<float>::max())
{
    return [=](Value const& value, auto& dest)
    {
        auto n = number(value);
        if (!n || *n < minimum || *n > maximum)
            return false;
        using T = std::remove_reference_t<decltype(dest)>;
        if constexpr (std::is_integral_v<T>) {
            if (std::trunc(*n) != *n || *n < std::numeric_limits<T>::lowest() ||
                *n > std::numeric_limits<T>::max())
                return false;
        }
        dest = static_cast<T>(*n);
        return true;
    };
}

bool boolean(Value const& value, bool& dest)
{
    if (!value.isa(Type::Bool))
        return false;
    dest = value.as<Type::Bool>();
    return true;
}

bool text(Value const& value, std::string& dest)
{
    if (!value.isa(Type::String))
        return false;
    dest = value.as<Type::String>();
    return true;
}

bool drawingColor(Value const& value, glm::fvec4& dest)
{
    if (value.isa(Type::Int)) {
        auto rgba = static_cast<uint32_t>(value.as<Type::Int>());
        dest = Color::fromRGB(rgba >> 8).toFVec4(float(rgba & 255U) / 255.F);
        return true;
    }
    if (!value.isa(Type::String))
        return false;
    auto spelling = std::string(value.as<Type::String>());
    Color parsed(spelling);
    if (!parsed.isValid())
        return false;
    dest = parsed.toFVec4();
    return true;
}

/** Fixed-size vector results use one projected SIMFIL array, retaining component order. */
template <size_t N, typename T>
bool components(Value const& value, T& dest)
{
    auto node = value.node();
    if (!value.isa(Type::Array) || !node || node->size() != N)
        return false;
    T decoded{};
    for (size_t i = 0; i < N; ++i) {
        auto item = node->at(i);
        if (!item || !numeric()(Value::field(item), decoded[i]))
            return false;
    }
    dest = decoded;
    return true;
}

template <class Enum>
auto choices(std::initializer_list<std::pair<std::string_view, Enum>> list)
{
    return [values = std::vector(list)](Value const& value, Enum& dest)
    {
        if (!value.isa(Type::String))
            return false;
        for (auto const& [name, option] : values) {
            if (name == value.as<Type::String>()) {
                dest = option;
                return true;
            }
        }
        return false;
    };
}

/**
 * YAML already carries typed numbers, booleans and sequences. Fixed-size
 * geometry vectors and label boxes use the same component order as the
 * projected arrays. Named choices and colours share the expression decoder.
 */
template<class T, class Decode>
void readDrawingLiteral(YAML::Node const& node, T& dest, Decode const& decode)
{
    if constexpr (std::is_same_v<T, glm::dvec3>) {
        auto parts = node.as<std::array<double, 3>>();
        dest = {parts[0], parts[1], parts[2]};
    } else if constexpr (std::is_same_v<T, std::array<float, 4>>) {
        if (node.IsScalar()) {
            dest.fill(node.as<float>());
        } else if (node.size() == 2) {
            auto pair = node.as<std::array<float, 2>>();
            dest = {pair[0], pair[1], pair[0], pair[1]};
        } else {
            dest = node.as<T>();
        }
    } else if constexpr (std::is_same_v<T, std::optional<std::pair<float, float>>>) {
        dest = node.as<std::pair<float, float>>();
    } else if constexpr (std::is_same_v<T, bool> || std::is_same_v<T, std::optional<bool>>) {
        bool flag;
        if (YAML::convert<bool>::decode(node, flag))
            decode(Value::make(flag), dest);
        else
            decode(Value::make(node.as<std::string>()), dest); // point-shape selects the outline.
    } else if constexpr (std::is_arithmetic_v<T>) {
        dest = node.as<T>();
    } else {
        auto text = node.as<std::string>();
        if constexpr (std::is_same_v<T, FeatureStyleRule::LengthUnit>)
            std::ranges::transform(text, text.begin(), [](unsigned char ch) {
                return static_cast<char>(std::tolower(ch));
            });
        decode(Value::make(std::move(text)), dest);
    }
}

auto tangentMode()
{
    using M = FeatureStyleRule::TangentMode;
    return choices<M>(
        {{"none", M::None},
         {"arrow", M::Arrow},
         {"end-arrow", M::EndArrow},
         {"bar", M::Bar},
         {"capped", M::Capped}});
}
auto units()
{
    using U = FeatureStyleRule::LengthUnit;
    return choices<U>(
        {{"pixels", U::Pixel},
         {"meters", U::Meter},
         {"pixel", U::Pixel},
         {"meter", U::Meter},
         {"px", U::Pixel},
         {"m", U::Meter}});
}
}  // namespace

/** Bound once during style parsing. Each setter touches exactly one drawing value in the
 * worker's reusable copy. A missing projection restores that leaf's literal or inherited
 * value even if the previous vertex supplied a valid override. */
std::vector<FeatureStyleRule::DrawingProperty> const& FeatureStyleRule::drawingProperties()
{
    static auto const properties = []
    {
        std::vector<DrawingProperty> result;
        auto field = [&](std::string name, auto access, auto decode)
        {
            result.push_back({
                .key = std::move(name),
                .readLiteral = [access, decode](FeatureStyleRule& rule, YAML::Node const& node) {
                    readDrawingLiteral(node, access(rule), decode);
                },
                .assign = [access, decode](FeatureStyleRule& out, FeatureStyleRule const& base, Value const& v) {
                    auto& dest = access(out);
                    dest = access(base);
                    return v.isa(Type::Null) || v.isa(Type::Undef) || decode(v, dest);
                }
            });
        };
        auto member = [&](std::string name, auto ptr, auto decode)
        {
            field(
                std::move(name),
                [ptr](auto& rule) -> auto& { return rule.*ptr; },
                decode);
        };
        auto tangent = [&](std::string name, auto ptr, auto decode)
        {
            field(
                "point-tangent-" + name,
                [ptr](auto& rule) -> auto& { return rule.tangent_.*ptr; },
                decode);
        };
        // These properties read their projected values in a renderer accessor.
        // Labels can consume several values and z-index groups keep their type.
        auto projected = [&](std::string key, std::string FeatureStyleRule::* expression,
                             DrawingProperty::ReadLiteral readLiteral = {}) {
            result.push_back({.key = std::move(key), .readLiteral = std::move(readLiteral),
                              .assign = {}, .expressionMember = expression});
        };
        // A colour includes an alpha channel. Read it before an explicit opacity.
        projected("color", &FeatureStyleRule::colorExpression_,
            [](FeatureStyleRule& rule, YAML::Node const& literal) {
                rule.color_ = Color(literal.as<std::string>()).toFVec4();
            });
        field(
            "opacity",
            [](auto& r) -> auto& { return r.color_.a; },
            numeric(0, 1));
        field(
            "vertical-offset",
            [](auto& r) -> auto& { return r.offset_.z; },
            numeric());
        field(
            "lateral-offset",
            [](auto& r) -> auto& { return r.offset_.x; },
            numeric());
        member("offset", &FeatureStyleRule::offset_, components<3, glm::dvec3>);
        member("offset-increment", &FeatureStyleRule::offsetIncrement_, components<3, glm::dvec3>);
        member(
            "billboard",
            &FeatureStyleRule::billboard_,
            [](Value const& v, std::optional<bool>& out)
            {
                bool b;
                if (!boolean(v, b))
                    return false;
                out = b;
                return true;
            });
        member("width", &FeatureStyleRule::width_, numeric(0));
        member("dash-length", &FeatureStyleRule::dashLength_, numeric(0));
        member("dash-gap", &FeatureStyleRule::dashGap_, numeric(0));
        member("label-size", &FeatureStyleRule::labelSize_, numeric(0));
        member("label-size-scale", &FeatureStyleRule::labelSizeScale_, numeric(0));
        member("label-size-min-pixels", &FeatureStyleRule::labelSizeMinPixels_, numeric(0));
        member("label-size-max-pixels", &FeatureStyleRule::labelSizeMaxPixels_, numeric(0));
        member("label-outline-width", &FeatureStyleRule::labelOutlineWidth_, numeric(0));
        member("label-border-width", &FeatureStyleRule::labelBorderWidth_, numeric(0));
        member("label-line-height", &FeatureStyleRule::labelLineHeight_, numeric(0));
        member("label-font-weight", &FeatureStyleRule::labelFontWeight_, numeric(0));
        member("label-angle", &FeatureStyleRule::labelAngle_, numeric());
        member("label-max-width", &FeatureStyleRule::labelMaxWidth_, numeric());
        member("label-collision-priority", &FeatureStyleRule::labelCollisionPriority_, numeric());
        member(
            "relation-line-height-offset",
            &FeatureStyleRule::relationLineHeightOffset_,
            numeric());
        member("label-opacity", &FeatureStyleRule::labelOpacity_, numeric(0, 1));
        member("selectable", &FeatureStyleRule::selectable_, boolean);
        member("depth-test", &FeatureStyleRule::depthTest_, boolean);
        member("surface-shading", &FeatureStyleRule::surfaceShading_, boolean);
        member("flat", &FeatureStyleRule::flat_, boolean);
        member("dashed", &FeatureStyleRule::dashed_, boolean);
        member("label-background", &FeatureStyleRule::labelBackground_, boolean);
        member("label-collision", &FeatureStyleRule::labelCollision_, boolean);
        member(
            "point-shape",
            &FeatureStyleRule::squareOutline_,
            choices<bool>({{"circle", false}, {"square-outline", true}}));
        member("label-color", &FeatureStyleRule::labelColor_, drawingColor);
        member("label-border-color", &FeatureStyleRule::labelBorderColor_, drawingColor);
        member("label-background-color", &FeatureStyleRule::labelBackgroundColor_, drawingColor);
        member("label-outline-color", &FeatureStyleRule::labelOutlineColor_, drawingColor);
        member("label-font-family", &FeatureStyleRule::labelFontFamily_, text);
        member("lateral-offset-unit", &FeatureStyleRule::lateralOffsetUnit_, units());
        member("dash-unit", &FeatureStyleRule::dashUnit_, units());
        member(
            "label-pixel-offset",
            &FeatureStyleRule::labelPixelOffset_,
            [](Value const& v, auto& out)
            {
                std::array<float, 2> pair;
                if (!components<2>(v, pair))
                    return false;
                out = std::pair{pair[0], pair[1]};
                return true;
            });
        member(
            "label-background-padding",
            &FeatureStyleRule::labelBackgroundPadding_,
            [](Value const& v, auto& out)
            {
                std::array<float, 2> pair;
                if (components<2>(v, pair)) {
                    out = {pair[0], pair[1], pair[0], pair[1]};
                    return true;
                }
                return components<4>(v, out);
            });
        member(
            "label-background-border-radius",
            &FeatureStyleRule::labelBackgroundBorderRadius_,
            [](Value const& v, auto& out)
            {
                float radius{};
                if (numeric(0)(v, radius)) {
                    out.fill(radius);
                    return true;
                }
                return components<4>(v, out);
            });
        member(
            "label-size-units",
            &FeatureStyleRule::labelSizeUnit_,
            choices<LabelSizeUnit>(
                {{"pixels", LabelSizeUnit::Pixel},
                 {"meters", LabelSizeUnit::Meter},
                 {"common", LabelSizeUnit::Common}}));
        member(
            "label-text-anchor",
            &FeatureStyleRule::labelTextAnchor_,
            choices<LabelTextAnchor>(
                {{"start", LabelTextAnchor::Start},
                 {"middle", LabelTextAnchor::Middle},
                 {"end", LabelTextAnchor::End}}));
        member(
            "label-alignment-baseline",
            &FeatureStyleRule::labelAlignmentBaseline_,
            choices<LabelAlignmentBaseline>(
                {{"top", LabelAlignmentBaseline::Top},
                 {"center", LabelAlignmentBaseline::Center},
                 {"bottom", LabelAlignmentBaseline::Bottom}}));
        member(
            "label-word-break",
            &FeatureStyleRule::labelWordBreak_,
            choices<LabelWordBreak>(
                {{"break-all", LabelWordBreak::BreakAll},
                 {"break-word", LabelWordBreak::BreakWord}}));
        tangent("mode", &PointTangent::mode, tangentMode());
        tangent("angle", &PointTangent::angle, numeric());
        tangent("length", &PointTangent::length, numeric(0));
        tangent("thickness", &PointTangent::thickness, numeric(0));
        tangent("length-unit", &PointTangent::lengthUnit, units());
        tangent("thickness-unit", &PointTangent::thicknessUnit, units());
        projected("arrow", &FeatureStyleRule::arrowExpression_,
            [](FeatureStyleRule& rule, YAML::Node const& literal) {
                if (auto arrow = parseArrowMode(literal.as<std::string>()))
                    rule.arrow_ = *arrow;
            });
        projected("min-lod", &FeatureStyleRule::minimumLodExpression_);
        projected("polygon-height", &FeatureStyleRule::polygonHeightExpression_,
            [](FeatureStyleRule& rule, YAML::Node const& literal) { rule.polygonHeight_ = literal.as<double>(); });
        projected("z-index", &FeatureStyleRule::zIndexExpression_,
            [](FeatureStyleRule& rule, YAML::Node const& literal) { rule.zIndex_ = literal.as<double>(); });
        projected("z-index-group", &FeatureStyleRule::zIndexGroupExpression_);
        projected("icon-url", &FeatureStyleRule::iconUrlExpression_,
            [](FeatureStyleRule& rule, YAML::Node const& literal) { rule.iconUrl_ = literal.as<std::string>(); });
        projected("label-text", &FeatureStyleRule::labelTextExpression_,
            [](FeatureStyleRule& rule, YAML::Node const& literal) { rule.labelText_ = literal.as<std::string>(); });
        return result;
    }();
    return properties;
}

std::vector<std::string> const& FeatureStyleRule::drawingExpressionProperties()
{
    static auto const keys = []
    {
        std::vector<std::string> result;
        for (auto const& property : drawingProperties())
            result.push_back(property.key);
        return result;
    }();
    return keys;
}

void FeatureStyleRule::parseDrawingProperties(YAML::Node const& yaml)
{
    auto const& properties = drawingProperties();
    for (size_t index = 0; index < properties.size(); ++index) {
        auto const& key = properties[index].key;
        auto expression = yaml[key + "-expression"];
        if (!expression && !yaml[key])
            continue;
        auto const& property = properties[index];
        if (auto literal = yaml[key]; literal && property.readLiteral)
            property.readLiteral(*this, literal);
        if (key == "point-tangent-mode")
            usesPointTangent_ = true;
        if (key == "opacity")
            hasExplicitOpacity_ = true;
        if (auto slot = property.expressionMember) {
            (this->*slot) = expression ? expression.as<std::string>() : std::string{};
            if (key == "color")
                hasExplicitColor_ = true;
            continue;
        }
        std::erase_if(
            drawingExpressions_,
            [&](auto const& binding) { return binding.first == index; });
        if (expression) {
            drawingExpressions_.emplace_back(index, expression.as<std::string>());
        }
    }
    // A single dash length specifies an equal gap unless the author supplies one.
    if (yaml["dash-length"] && !yaml["dash-gap"])
        dashGap_ = dashLength_;
}

void FeatureStyleRule::resolveDrawingProperties(BoundEvalFun const& eval, FeatureStyleRule& target)
    const
{
    for (auto const& [index, expression] : drawingExpressions_) {
        auto const& property = drawingProperties()[index];
        if (!property.assign(target, *this, eval.evaluate(expression))) {
            eval.reportIssue(
                property.key + "-expression",
                expression,
                "The result has the wrong type or is outside the accepted range. Using the "
                "declared fallback.",
                index_);
        }
    }
}
}  // namespace erdblick
