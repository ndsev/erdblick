#include "erdblick/rule.h"

#include <algorithm>
#include <cmath>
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
            result.push_back(
                {std::move(name),
                 [=](FeatureStyleRule& out, FeatureStyleRule const& base, Value const& v)
                 {
                     auto& dest = access(out);
                     dest = access(base);
                     return v.isa(Type::Null) || v.isa(Type::Undef) || decode(v, dest);
                 }});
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
    if (auto shape = yaml["point-shape"])
        squareOutline_ = shape.as<std::string>() == "square-outline";
    if (auto mode = yaml["point-tangent-mode"]) {
        tangentMode()(Value::make(mode.as<std::string>()), tangent_.mode);
        usesPointTangent_ = true;
    }
    if (yaml["point-tangent-mode-expression"])
        usesPointTangent_ = true;
    if (auto n = yaml["point-tangent-angle"])
        tangent_.angle = n.as<double>();
    if (auto n = yaml["point-tangent-length"])
        tangent_.length = n.as<float>();
    if (auto n = yaml["point-tangent-thickness"])
        tangent_.thickness = n.as<float>();
    if (auto u = yaml["point-tangent-length-unit"])
        units()(Value::make(u.as<std::string>()), tangent_.lengthUnit);
    if (auto u = yaml["point-tangent-thickness-unit"])
        units()(Value::make(u.as<std::string>()), tangent_.thicknessUnit);
    auto const& properties = drawingProperties();
    for (size_t index = 0; index < properties.size(); ++index) {
        auto const& key = properties[index].key;
        auto expression = yaml[key + "-expression"];
        if (!expression && !yaml[key])
            continue;
        std::erase_if(
            drawingExpressions_,
            [&](auto const& binding) { return binding.first == index; });
        if (expression) {
            if (key == "opacity")
                hasExplicitOpacity_ = true;
            drawingExpressions_.emplace_back(index, expression.as<std::string>());
        }
    }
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
