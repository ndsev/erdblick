#include "style-filter-plan.h"
#include "mapget/model/simfilutil.h"
#include "simfil/simfil.h"

#include <algorithm>
#include <cctype>
#include <limits>
#include <optional>
#include <set>
#include <sstream>
#include <stdexcept>
#include <type_traits>
#include <utility>

#include <nlohmann/json.hpp>

namespace erdblick
{
namespace
{

constexpr std::string_view kMergeCount = "$mergeCount";
constexpr std::string_view kServerMergeCount = "count($features.*)";

bool identifierCharacter(char value)
{
    auto const byte = static_cast<unsigned char>(value);
    return std::isalnum(byte) || value == '_' || value == '$';
}

/**
 * Search with identifier-boundary checks. This is a textual scan used for the
 * reserved merge-count convenience, not a full SIMFIL parse.
 */
bool containsIdentifier(std::string_view expression, std::string_view identifier)
{
    size_t offset = 0;
    while ((offset = expression.find(identifier, offset)) != std::string_view::npos) {
        auto const before = offset == 0 || !identifierCharacter(expression[offset - 1]);
        auto const end = offset + identifier.size();
        auto const after = end == expression.size() || !identifierCharacter(expression[end]);
        if (before && after) {
            return true;
        }
        offset = end;
    }
    return false;
}

/** A generated filter, including constant true/false cases that need no expression. */
struct Predicate
{
    /** Empty means the predicate is unconditionally true. */
    std::optional<std::string> expression;
    bool alwaysFalse = false;
};

/** Join membership requirements while folding constant predicates. */
Predicate conjunction(Predicate left, Predicate right)
{
    if (left.alwaysFalse || right.alwaysFalse) {
        return Predicate{std::nullopt, true};
    }
    if (!left.expression) {
        return right;
    }
    if (!right.expression) {
        return left;
    }
    return Predicate{"(" + *left.expression + ") and (" + *right.expression + ")"};
}

/** Admit the union of branch candidates, folding unconditional and impossible cases. */
Predicate disjunction(std::vector<Predicate> predicates)
{
    predicates.erase(
        std::remove_if(
            predicates.begin(),
            predicates.end(),
            [](Predicate const& predicate) { return predicate.alwaysFalse; }),
        predicates.end());
    if (predicates.empty()) {
        return Predicate{std::nullopt, true};
    }
    for (auto const& predicate : predicates) {
        if (!predicate.expression) {
            return {};
        }
    }
    if (predicates.size() == 1) {
        return std::move(predicates.front());
    }
    std::ostringstream result;
    for (size_t index = 0; index < predicates.size(); ++index) {
        if (index) {
            result << " or ";
        }
        result << '(' << *predicates[index].expression << ')';
    }
    return Predicate{result.str()};
}

/**
 * Collect everything that can reach a concrete descendant. Both first-of and
 * all-of need this union on the server; the renderer still chooses which branches
 * to draw after receiving the projected values.
 */
template <class OwnPredicate>
Predicate eligible(FeatureStyleRule const& rule, OwnPredicate const& ownPredicate)
{
    Predicate result = ownPredicate(rule);
    if (rule.branchMode() == FeatureStyleRule::BranchMode::None) {
        return result;
    }
    std::vector<Predicate> children;
    children.reserve(rule.subRules().size());
    for (auto const& child : rule.subRules()) {
        children.push_back(eligible(child, ownPredicate));
    }
    return conjunction(std::move(result), disjunction(std::move(children)));
}

Predicate featurePredicate(FeatureStyleRule const& rule)
{
    return rule.filter().empty() ? Predicate{} : Predicate{rule.filter()};
}

/**
 * Compute branch eligibility for one produced type, excluding type-mismatched
 * children before point-grid membership and counts are determined.
 */
Predicate eligibleForFeatureType(FeatureStyleRule const& rule, std::string_view featureType)
{
    if (!rule.maybeMatchesType(featureType)) {
        return Predicate{std::nullopt, true};
    }
    auto result = featurePredicate(rule);
    if (rule.branchMode() == FeatureStyleRule::BranchMode::None) {
        return result;
    }
    std::vector<Predicate> children;
    children.reserve(rule.subRules().size());
    for (auto const& child : rule.subRules()) {
        children.push_back(eligibleForFeatureType(child, featureType));
    }
    return conjunction(std::move(result), disjunction(std::move(children)));
}

/**
 * Keep group membership exact across feature types. When their predicates differ,
 * guard each predicate with typeId before combining them; a broader union would
 * include unrelated members in the group count and its projections.
 */
Predicate
exactGroupPredicate(FeatureStyleRule const& rule, std::vector<std::string> const& featureTypes)
{
    std::vector<Predicate> predicates;
    predicates.reserve(featureTypes.size());
    for (auto const& featureType : featureTypes) {
        predicates.push_back(eligibleForFeatureType(rule, featureType));
    }
    if (predicates.empty()) {
        return Predicate{std::nullopt, true};
    }

    auto const& first = predicates.front();
    auto const equal = std::ranges::all_of(
        predicates,
        [&](Predicate const& predicate) {
            return predicate.alwaysFalse == first.alwaysFalse &&
                predicate.expression == first.expression;
        });
    if (equal) {
        return first;
    }

    std::vector<Predicate> guarded;
    guarded.reserve(featureTypes.size());
    for (size_t index = 0; index < featureTypes.size(); ++index) {
        auto predicate = predicates[index];
        if (predicate.alwaysFalse) {
            continue;
        }
        auto typeGate = Predicate{"typeId == " + nlohmann::json(featureTypes[index]).dump()};
        guarded.push_back(conjunction(std::move(typeGate), std::move(predicate)));
    }
    return disjunction(std::move(guarded));
}

/**
 * Combine attribute filter, name/layer selectors and validity requirement in the
 * attribute-entry context used by mapget.
 */
Predicate attributeEntryPredicate(FeatureStyleRule const& rule)
{
    auto regexLiteral = [](std::string_view pattern)
    {
        std::string result = "re\"";
        result.reserve(pattern.size() + 4U);
        for (auto const character : pattern) {
            if (character == '"') {
                result.push_back('\\');
            }
            result.push_back(character);
        }
        result.push_back('"');
        return result;
    };
    auto result = Predicate{rule.entryFilter()};
    if (auto const& pattern = rule.attributeTypePattern()) {
        result = conjunction(std::move(result), Predicate{"$name == " + regexLiteral(*pattern)});
    }
    if (auto const& pattern = rule.attributeLayerTypePattern()) {
        result = conjunction(std::move(result), Predicate{"$layer == " + regexLiteral(*pattern)});
    }
    if (auto const& hasValidity = rule.attributeValidityGeometry()) {
        result = conjunction(
            std::move(result),
            Predicate{std::string("$hasValidity == ") + (*hasValidity ? "true" : "false")});
    }
    return result;
}

/**
 * Detect a grouping cycle: a member cannot be selected using a count that only
 * exists after membership has been decided.
 */
bool membershipUsesMergeCount(FeatureStyleRule const& rule)
{
    if (containsIdentifier(rule.filter(), kMergeCount) ||
        (rule.entryFilter() && containsIdentifier(*rule.entryFilter(), kMergeCount)))
    {
        return true;
    }
    return std::ranges::any_of(rule.subRules(), membershipUsesMergeCount);
}

/**
 * Deduplicate projection expressions while preserving the order of first use.
 * The renderer binds columns by this stable expression order.
 */
class StableFields
{
public:
    void append(std::string expression)
    {
        if (expression.empty() || !seen_.insert(expression).second) {
            return;
        }
        values_.push_back(std::move(expression));
    }

    [[nodiscard]] std::vector<std::string> take() { return std::move(values_); }

private:
    std::set<std::string> seen_;
    std::vector<std::string> values_;
};

/** Keep feature and terminal-entry projections separate while recording group-only use. */
struct ExpressionCollection
{
    StableFields feature;
    StableFields entry;
    bool usesMergeCount = false;
};

/**
 * Track merge-count dependencies and expand group expressions before registering
 * their stable server projection slot.
 */
void appendExpression(
    ExpressionCollection& result,
    StableFields& fields,
    std::string const& expression,
    bool group)
{
    if (expression.empty()) {
        return;
    }
    auto const hasMergeCount = containsIdentifier(expression, kMergeCount);
    result.usesMergeCount = result.usesMergeCount || hasMergeCount;
    fields.append(group ? expandStyleExpressionForFilter(expression) : expression);
}

/**
 * Gather authored expressions from a feature rule tree. The server already
 * applies the ordinary top-level filter; child filters still need projected values.
 * Grouped rules evaluate in the group entry context rather than an individual feature.
 */
void collectFeatureTree(
    FeatureStyleRule const& rule,
    ExpressionCollection& result,
    bool group,
    bool serverGatedRoot = false)
{
    for (auto const& [property, expression] : rule.expressionUses()) {
        if (property == "attribute-filter" || (serverGatedRoot && property == "filter")) {
            continue;
        }
        appendExpression(result, group ? result.entry : result.feature, expression, group);
    }
    for (auto const& child : rule.subRules()) {
        collectFeatureTree(child, result, group);
    }
}

/**
 * Attribute and shape-point rules select their host with the ordinary filter.
 * Their colours, labels and other presentation fields use the terminal entry.
 */
void collectEntryTree(FeatureStyleRule const& rule, ExpressionCollection& result,
                      FeatureStyleRule const* pointSeriesChannelRule = nullptr)
{
    if (pointSeriesChannelRule) {
        if (rule.attributeTypePattern() && rule.attributeTypePattern() != pointSeriesChannelRule->attributeTypePattern())
            result.entry.append("$name");
        if (rule.attributeLayerTypePattern() && rule.attributeLayerTypePattern() != pointSeriesChannelRule->attributeLayerTypePattern())
            result.entry.append("$layer");
    }
    for (auto const& [property, expression] : rule.expressionUses()) {
        appendExpression(
            result,
            property == "filter" ? result.feature : result.entry,
            expression,
            false);
    }
    for (auto const& child : rule.subRules()) {
        collectEntryTree(child, result, pointSeriesChannelRule);
    }
}

/**
 * Project relation-rule expressions against relation entries; endpoint feature
 * styles are collected separately in their feature context.
 */
void collectRelationEntryTree(FeatureStyleRule const& rule, ExpressionCollection& result)
{
    for (auto const& [_, expression] : rule.expressionUses()) {
        appendExpression(result, result.entry, expression, false);
    }
    for (auto const& child : rule.subRules()) {
        collectRelationEntryTree(child, result);
    }
}

/** Restrict the rule to types actually produced by this layer, using its schema. */
std::vector<std::string>
concreteFeatureTypes(FeatureStyleRule const& rule, mapget::LayerInfo const& layerInfo)
{
    std::vector<std::string> result;
    for (auto const& featureType : layerInfo.layerSchema()->featureTypes()) {
        if (rule.maybeMatchesType(featureType)) {
            result.push_back(featureType);
        }
    }
    return result;
}

struct GroupDefinition
{
    bool any = false;
    bool all = true;
    bool sameSize = true;
    std::optional<glm::dvec3> size;
};

bool sameVector(glm::dvec3 const& left, glm::dvec3 const& right)
{
    return left.x == right.x && left.y == right.y && left.z == right.z;
}

/**
 * Require all concrete leaves to agree on grouping and cell size before they can
 * share one server group channel.
 */
GroupDefinition groupDefinition(FeatureStyleRule const& rule)
{
    GroupDefinition result;
    rule.forEachConcreteRule(
        [&](FeatureStyleRule const& concrete)
        {
            auto const& size = concrete.pointMergeGridCellSize();
            result.any = result.any || size.has_value();
            result.all = result.all && size.has_value();
            if (!size) {
                return;
            }
            if (!result.size) {
                result.size = *size;
            }
            else if (!sameVector(*result.size, *size)) {
                result.sameSize = false;
            }
        });
    return result;
}

struct GeometryNameDefinition
{
    bool initialized = false;
    bool compatible = true;
    std::optional<std::string> name;
};

/**
 * Retain a single geometry-name selector only while every concrete leaf agrees.
 * A mismatch requires broader geometry delivery or rejection of a grouped rule.
 */
void mergeGeometryNames(GeometryNameDefinition& result, FeatureStyleRule const& rule)
{
    rule.forEachConcreteRule(
        [&](FeatureStyleRule const& concrete)
        {
            auto const& name = concrete.geometryName();
            if (!result.initialized) {
                result.initialized = true;
                result.name = name;
                return;
            }
            if (result.name != name) {
                result.compatible = false;
                result.name.reset();
            }
        });
}

uint32_t geometryBit(mapget::GeomType type)
{
    return uint32_t{1} << static_cast<std::underlying_type_t<mapget::GeomType>>(type);
}

/** Retain the source rule index and invalidate the whole plan on a planning error. */
void addIssue(StyleFilterPlan& plan, FeatureStyleRule const& rule, std::string message)
{
    plan.valid = false;
    plan.issues.push_back(StyleFilterPlanIssue{rule.index(), std::move(message)});
}

/**
 * Share only feature channels with identical membership and geometry policy.
 * Their projection fields can be unioned without changing the selected rows.
 */
bool canShareFeatureChannel(
    mapget::FeatureLayerFilterChannel const& left,
    mapget::FeatureLayerFilterChannel const& right)
{
    return left.scope_ == mapget::FeatureLayerFilterScope::Feature &&
        right.scope_ == mapget::FeatureLayerFilterScope::Feature && !left.group_ && !right.group_ &&
        !left.relation_ && !right.relation_ && left.rewrite_ == right.rewrite_ &&
        left.featureTypes_ == right.featureTypes_ && left.featureFilter_ == right.featureFilter_ &&
        left.entryFilter_ == right.entryFilter_ && left.geometryTypes_ == right.geometryTypes_ &&
        left.geometryName_ == right.geometryName_ &&
        left.pointCloudMaxPoints_ == right.pointCloudMaxPoints_;
}

/** Merge projection columns without changing any existing column position. */
void appendUniqueFields(std::vector<std::string>& target, std::vector<std::string> const& source)
{
    for (auto const& field : source) {
        if (std::ranges::find(target, field) == target.end()) {
            target.push_back(field);
        }
    }
}

/**
 * Coalesce compatible feature rules into the first matching channel. Preserve
 * their source indices in channelId so the renderer can apply every authored rule.
 */
void appendChannel(
    StyleFilterPlan& plan,
    mapget::FeatureLayerFilterChannel channel,
    uint32_t ruleIndex)
{
    auto const shared = std::ranges::find_if(
        plan.channels,
        [&](mapget::FeatureLayerFilterChannel const& candidate)
        { return canShareFeatureChannel(candidate, channel); });
    if (shared == plan.channels.end()) {
        plan.channels.push_back(std::move(channel));
        return;
    }
    if (shared->channelId_.starts_with("style-rule:")) {
        shared->channelId_.replace(0, std::string_view("style-rule:").size(), "style-rules:");
    }
    shared->channelId_ += "," + std::to_string(ruleIndex);
    appendUniqueFields(shared->featureFields_, channel.featureFields_);
    appendUniqueFields(shared->entryFields_, channel.entryFields_);
}

std::string scopeName(mapget::FeatureLayerFilterScope scope)
{
    switch (scope) {
    case mapget::FeatureLayerFilterScope::Feature: return "feature";
    case mapget::FeatureLayerFilterScope::Attribute: return "attribute";
    case mapget::FeatureLayerFilterScope::Relation: return "relation";
    case mapget::FeatureLayerFilterScope::ShapePoint: return "shapepoint";
    case mapget::FeatureLayerFilterScope::ShapePointAttribute: return "shapepoint-attribute";
    case mapget::FeatureLayerFilterScope::Auto: return "auto";
    }
    return "feature";
}

JsValue stringList(std::vector<std::string> const& values)
{
    auto result = JsValue::List();
    for (auto const& value : values) {
        result.push(JsValue(value));
    }
    return result;
}

/**
 * Serialize the generic mapget channel contract, including optional grouping and
 * relation settings, for the browser transport owner.
 */
JsValue channelToJsValue(mapget::FeatureLayerFilterChannel const& channel)
{
    auto result = JsValue::Dict({
        {"channelId", JsValue(channel.channelId_)},
        {"scope", JsValue(scopeName(channel.scope_))},
        {"rewrite", JsValue(channel.rewrite_)},
        {"featureTypes", stringList(channel.featureTypes_)},
        {"featureFields", stringList(channel.featureFields_)},
        {"entryFields", stringList(channel.entryFields_)},
        {"geometryTypes", JsValue(channel.geometryTypes_)},
        {"geometryName", JsValue(channel.geometryName_.value_or("*"))},
    });
    if (channel.pointCloudMaxPoints_)
        result.set("pointCloudMaxPoints", JsValue(*channel.pointCloudMaxPoints_));
    if (channel.featureFilter_) {
        result.set("featureFilter", JsValue(*channel.featureFilter_));
    }
    if (channel.entryFilter_) {
        result.set("entryFilter", JsValue(*channel.entryFilter_));
    }
    if (channel.pointSeries_) {
        auto options = JsValue::Dict();
        auto const& series = *channel.pointSeries_;
        if (series.attributeType_) options.set("attributeType", JsValue(*series.attributeType_));
        if (series.attributeLayerType_) options.set("attributeLayerType", JsValue(*series.attributeLayerType_));
        if (series.field_) options.set("field", JsValue(*series.field_));
        result.set("pointSeries", options);
    }
    if (channel.group_) {
        result.set(
            "group",
            JsValue::Dict({
                {"kind", JsValue("point-grid")},
                {"origin",
                 JsValue::List({
                     JsValue(channel.group_->origin_.x),
                     JsValue(channel.group_->origin_.y),
                     JsValue(channel.group_->origin_.z),
                 })},
                {"cellSize",
                 JsValue::List({
                     JsValue(channel.group_->cellSize_.x),
                     JsValue(channel.group_->cellSize_.y),
                     JsValue(channel.group_->cellSize_.z),
                 })},
            }));
    }
    if (channel.relation_) {
        auto relation = JsValue::Dict({
            {"recursive", JsValue(channel.relation_->recursive_)},
            {"mergeTwoway", JsValue(channel.relation_->mergeTwoway_)},
        });
        if (channel.relation_->relationNamePattern_) {
            relation.set("namePattern", JsValue(*channel.relation_->relationNamePattern_));
        }
        result.set("relation", relation);
    }
    return result;
}

/** Use the scalar domain accepted by mapget's filter request bindings. */
simfil::Value optionConstant(std::string const& name, nlohmann::json const& value)
{
    using Kind = nlohmann::json::value_t;
    switch (value.type()) {
    case Kind::null: return simfil::Value::null();
    case Kind::boolean: return simfil::Value::make(value.get<bool>());
    case Kind::string: return simfil::Value::make(value.get<std::string>());
    case Kind::number_float: return simfil::Value::make(value.get<double>());
    case Kind::number_unsigned:
        if (value.get<uint64_t>() > static_cast<uint64_t>(std::numeric_limits<int64_t>::max()))
            throw std::invalid_argument("Style option '" + name + "' exceeds the signed 64-bit SIMFIL range");
        [[fallthrough]];
    case Kind::number_integer: return simfil::Value::make(value.get<int64_t>());
    default: throw std::invalid_argument("Style option '" + name + "' requires a scalar value");
    }
}

}  // namespace

std::string expandStyleExpressionForFilter(std::string_view expression)
{
    std::string result;
    result.reserve(expression.size());
    size_t cursor = 0;
    while (cursor < expression.size()) {
        auto const offset = expression.find(kMergeCount, cursor);
        if (offset == std::string_view::npos) {
            result.append(expression.substr(cursor));
            break;
        }
        auto const before = offset == 0 || !identifierCharacter(expression[offset - 1]);
        auto const end = offset + kMergeCount.size();
        auto const after = end == expression.size() || !identifierCharacter(expression[end]);
        if (!before || !after) {
            result.append(expression.substr(cursor, end - cursor));
            cursor = end;
            continue;
        }
        result.append(expression.substr(cursor, offset - cursor));
        result.append(kServerMergeCount);
        cursor = end;
    }
    return result;
}

std::string FeatureLayerStyle::geometryDisplaySelectors(
    std::string const& typesJson,
    std::string const& optionsJson,
    uint8_t lod) const
{
    auto types = nlohmann::json::parse(typesJson).get<std::vector<std::string>>();
    auto environment = mapget::makeEnvironment(simfil::Environment::WithNewStringCache);
    auto const options = nlohmann::json::parse(optionsJson);
    for (auto const& [id, value] : options.items())
        environment->constants.insert_or_assign(id, optionConstant(id, value));
    // A view unions predicates from independent styles. Bind each option while the
    // originating sheet is known. SIMFIL decides which words are actually constants.
    auto bind = [&environment](std::string const& expression) {
        if (expression.empty() || environment->constants.empty()) return expression;
        auto bound = simfil::specializeQueryConstants(*environment, expression);
        return bound.value_or(expression);
    };
    auto selectors = nlohmann::json::array();
    auto join = [](std::string const& a, std::string const& op, std::string const& b)
    {
        if (a.empty())
            return b;
        if (b.empty())
            return a;
        return "(" + a + ") " + op + " (" + b + ")";
    };
    // Stored feature predicates use any(...) even for simple checkbox bindings.
    // Fold these before allocating a channel or expanding a first-of fallback.
    // Data-dependent expressions keep their ordinary producer evaluation.
    auto gateFor = [&](std::string const& expression)
    {
        auto gate = bind(expression);
        if (gate == "any(false)")
            return std::string("false");
        if (gate == "any(true)")
            return std::string("true");
        return gate;
    };
    for (auto const& type : types) {
        for (auto const& top : rules()) {
            if (top.scope() != FeatureStyleRule::Feature ||
                !top.supportsMode(FeatureStyleRule::NoHighlight) || !top.supportsLod(lod))
                continue;
            // first-of chooses its first matching feature branch before checking the
            // geometry of that leaf. Reproduce that exclusion for overlapping rules.
            auto visit = [&](auto const& self, FeatureStyleRule const& rule, std::string ancestors)
                -> std::string
            {
                if (!rule.maybeMatchesType(type))
                    return "false";
                auto gate = gateFor(rule.filter());
                if (gate == "false")
                    return gate;
                if (gate == "true")
                    gate.clear();
                auto host = join(ancestors, "and", gate);
                if (rule.branchMode() == FeatureStyleRule::BranchMode::None) {
                    if (rule.geometryTypesMask()) {
                        // Native presentation rounds a numeric minimum upwards and clamps it
                        // to the paint's LOD ladder. Null and non-numeric projections use zero.
                        // At maximum LOD every feature passes without evaluating that column.
                        if (lod < FeatureStyleRule::kMaximumLod &&
                            !rule.minimumLodExpression().empty()) {
                            auto minimum = bind(rule.minimumLodExpression());
                            auto exceeds = "(" + minimum +
                                ").((typeof _ == 'float' or typeof _ == 'int') and _ > " +
                                std::to_string(lod) + ")";
                            host = join(host, "and", "not any(" + exceeds + ")");
                        }
                        selectors.push_back(
                            {{"type", type},
                             {"mask", rule.geometryTypesMask()},
                             {"name", rule.geometryName().value_or("")},
                             {"filter", host}});
                    }
                    return gate.empty() ? "true" : gate;
                }
                std::string previous;
                for (auto const& child : rule.subRules()) {
                    auto condition = host;
                    if (rule.branchMode() == FeatureStyleRule::BranchMode::FirstOf &&
                        !previous.empty())
                        condition = join(host, "and", "not (" + previous + ")");
                    auto admitted = self(self, child, std::move(condition));
                    if (admitted == "false")
                        continue;
                    if (admitted == "true") {
                        previous = admitted;
                        if (rule.branchMode() == FeatureStyleRule::BranchMode::FirstOf)
                            break;
                    }
                    else if (previous != "true")
                        previous = join(previous, "or", admitted);
                }
                return previous.empty() ?
                    "false" :
                    previous == "true" ?
                    (gate.empty() ? "true" : gate) :
                    join(gate, "and", previous);
            };
            visit(visit, top, {});
        }
    }
    return selectors.dump();
}

StyleFilterPlan planStyleFilter(
    FeatureLayerStyle const& style,
    mapget::LayerInfo const& layerInfo,
    FeatureStyleRule::HighlightMode highlightMode,
    uint8_t lod)
{
    StyleFilterPlan plan;
    if (!style.isValid()) {
        plan.valid = false;
        plan.issues.push_back({0, "Cannot plan an invalid stylesheet."});
        return plan;
    }

    // A vertex can carry several readings, including zero and reserved codes.
    // Send only names, values and units, never the source records or contributors.
    std::set<std::string> seenFields;
    if (auto schema = layerInfo.layerSchema()) {
        for (auto const& series : schema->pointSeries()) {
            for (auto const& field : series.fields_) {
                if (!seenFields.insert(field.name_).second)
                    continue;
                auto name = nlohmann::json(field.name_).dump();
                auto& expression = plan.pointValuesExpression;
                if (expression.empty())
                    expression = StyleFilterPlan::PointValuesPrefix;
                else
                    expression += ",";
                expression += "_[" + name + "].*.arr(" + name +
                    R"(,value == null and (status or "—") or value,unit or ""))";
            }
        }
        if (!plan.pointValuesExpression.empty())
            plan.pointValuesExpression += ")";
    }

    for (auto const& rule : style.rules()) {
        if (!rule.supportsMode(highlightMode) || !rule.supportsLod(lod)) {
            continue;
        }

        auto featureTypes = concreteFeatureTypes(rule, layerInfo);
        if (featureTypes.empty()) {
            continue;
        }

        mapget::FeatureLayerFilterChannel channel;
        channel.channelId_ = "style-rule:" + std::to_string(rule.index());
        channel.featureTypes_ = std::move(featureTypes);
        channel.rewrite_ = false;

        auto group = groupDefinition(rule);
        if (group.any && (!group.all || !group.sameSize || !group.size)) {
            addIssue(
                plan,
                rule,
                "One top-level rule cannot mix grouped and ungrouped leaves or point-grid cell "
                "sizes.");
            continue;
        }

        // Choose the server evaluation context before collecting projection columns.
        ExpressionCollection expressions;
        if (group.any) {
            if (rule.scope() != FeatureStyleRule::Feature) {
                addIssue(
                    plan,
                    rule,
                    "Point-grid grouping initially supports feature-scope rules only.");
                continue;
            }
            if (membershipUsesMergeCount(rule)) {
                addIssue(
                    plan,
                    rule,
                    "$mergeCount cannot participate in pre-group membership filters.");
                continue;
            }

            auto names = GeometryNameDefinition{};
            mergeGeometryNames(names, rule);
            if (!names.compatible) {
                addIssue(
                    plan,
                    rule,
                    "Point-grid leaves require one identical geometry-name selector, including "
                    "wildcard.");
                continue;
            }
            auto const pointBit = geometryBit(mapget::GeomType::Points);
            bool pointOnly = true;
            rule.forEachConcreteRule(
                [&](FeatureStyleRule const& concrete)
                { pointOnly = pointOnly && concrete.geometryTypesMask() == pointBit; });
            if (!pointOnly) {
                addIssue(plan, rule, "Point-grid leaves must select only point geometry.");
                continue;
            }

            collectFeatureTree(rule, expressions, true);
            channel.scope_ = mapget::FeatureLayerFilterScope::Feature;
            channel.geometryTypes_ = pointBit;
            channel.geometryName_ = names.name;
            channel.featureFilter_ = exactGroupPredicate(rule, channel.featureTypes_).expression;
            channel.group_ =
                mapget::FeatureLayerPointGridGroup{glm::dvec3{0.0, 0.0, 0.0}, *group.size};
            channel.entryFields_ = expressions.entry.take();
        }
        else if (rule.scope() == FeatureStyleRule::Attribute || rule.isShapePointScope()) {
            const bool sampleScope = rule.scope() == FeatureStyleRule::ShapePointAttribute;
            collectEntryTree(rule, expressions, sampleScope ? &rule : nullptr);
            if (rule.scope() == FeatureStyleRule::Attribute) {
                channel.scope_ = mapget::FeatureLayerFilterScope::Attribute;
                channel.entryFilter_ = eligible(rule, attributeEntryPredicate).expression;
            }
            else {
                channel.scope_ = sampleScope ? mapget::FeatureLayerFilterScope::ShapePointAttribute
                                            : mapget::FeatureLayerFilterScope::ShapePoint;
                if (sampleScope) {
                    channel.pointSeries_ = mapget::FeatureLayerPointSeriesOptions{
                        .attributeType_ = rule.attributeTypePattern(),
                        .attributeLayerType_ = rule.attributeLayerTypePattern(),
                        .field_ = rule.attributePointSeriesField()
                    };
                }
                channel.entryFilter_ = eligible(rule, [](FeatureStyleRule const& branch) {
                    return Predicate{branch.entryFilter()};
                }).expression;
            }
            channel.geometryTypes_ = rule.effectiveGeometryTypesMask();
            channel.geometryName_ = rule.effectiveGeometryName();
            channel.featureFilter_ = eligible(rule, featurePredicate).expression;
            channel.featureFields_ = expressions.feature.take();
            channel.entryFields_ = expressions.entry.take();
        }
        else if (rule.scope() == FeatureStyleRule::Relation) {
            collectRelationEntryTree(rule, expressions);
            if (auto marker = rule.relationLineEndMarkerStyle()) {
                collectRelationEntryTree(*marker, expressions);
            }
            if (auto source = rule.relationSourceStyle()) {
                collectFeatureTree(*source, expressions, false);
            }
            if (auto target = rule.relationTargetStyle()) {
                collectFeatureTree(*target, expressions, false);
            }

            channel.scope_ = mapget::FeatureLayerFilterScope::Relation;
            // The outer line is synthesized from endpoint centers. Restricting
            // copied endpoint geometry to the outer rule's "line" presentation
            // mask would make point-to-point relations disappear.
            channel.geometryTypes_ = mapget::FeatureLayerFilterChannel::AllGeometryTypes;
            auto names = GeometryNameDefinition{};
            mergeGeometryNames(names, rule);
            if (auto source = rule.relationSourceStyle()) {
                mergeGeometryNames(names, *source);
            }
            if (auto target = rule.relationTargetStyle()) {
                mergeGeometryNames(names, *target);
            }
            channel.geometryName_ = names.compatible ? names.name : std::nullopt;
            channel.entryFilter_ = rule.filter().empty() ?
                std::nullopt :
                std::optional<std::string>{rule.filter()};
            channel.featureFields_ = expressions.feature.take();
            channel.entryFields_ = expressions.entry.take();
            channel.relation_ = mapget::FeatureLayerStoredRelationOptions{
                rule.relationTypePattern(),
                rule.relationRecursive(),
                rule.relationMergeTwoWay(),
            };
        }
        else {
            collectFeatureTree(rule, expressions, false, true);
            channel.scope_ = mapget::FeatureLayerFilterScope::Feature;
            channel.geometryTypes_ = rule.effectiveGeometryTypesMask();
            channel.geometryName_ = rule.effectiveGeometryName();
            channel.featureFilter_ = eligible(rule, featurePredicate).expression;
            channel.featureFields_ = expressions.feature.take();
        }

        // One channel carries one point-cloud budget; nested leaves must inherit it.
        auto consistentCloudPolicy = [&](auto const& self, FeatureStyleRule const& child) -> bool
        {
            if (child.pointCloud() != rule.pointCloud() ||
                (child.pointCloud() && child.pointCloudMaxPoints() != rule.pointCloudMaxPoints()))
                return false;
            return std::ranges::all_of(
                child.subRules(),
                [&](auto const& sub) { return self(self, sub); });
        };
        if (!consistentCloudPolicy(consistentCloudPolicy, rule)) {
            addIssue(
                plan,
                rule,
                "point-cloud and point-cloud-max-points must be set on the top-level rule and "
                "inherited by every subrule.");
            continue;
        }
        if (rule.pointCloud()) {
            if (channel.scope_ != mapget::FeatureLayerFilterScope::Feature ||
                channel.geometryTypes_ != (1U << static_cast<unsigned>(mapget::GeomType::Points)) ||
                channel.group_ || channel.relation_)
            {
                addIssue(
                    plan,
                    rule,
                    "point-cloud requires a feature-scope point-only rule without grouping or "
                    "relations.");
                continue;
            }
            channel.pointCloudMaxPoints_ = rule.pointCloudMaxPoints();
        }

        if (expressions.usesMergeCount && !channel.group_) {
            addIssue(
                plan,
                rule,
                "$mergeCount is supported only by feature-scope point-grid rules.");
            continue;
        }

        if (highlightMode == FeatureStyleRule::NoHighlight && rule.selectedFeatureOption()) {
            // Each point rule owns one channel. Changing its coverage must preserve its
            // channel ID, projection slots and pick identity in the ordinary renderer.
            plan.selectedFeatureOptions.emplace(channel.channelId_, *rule.selectedFeatureOption());
        }
        appendChannel(plan, std::move(channel), rule.index());
    }

    return plan;
}

NativeJsValue StyleFilterPlan::toJsValue() const
{
    auto channelList = JsValue::List();
    for (auto const& channel : channels) {
        channelList.push(channelToJsValue(channel));
    }
    auto issueList = JsValue::List();
    for (auto const& issue : issues) {
        issueList.push(JsValue::Dict({
            {"ruleIndex", JsValue(issue.ruleIndex)},
            {"message", JsValue(issue.message)},
        }));
    }
    auto result = JsValue::Dict({
        {"valid", JsValue(valid)},
        {"channels", channelList},
        {"issues", issueList},
    });
    if (!pointValuesExpression.empty())
        result.set("pointValuesExpression", JsValue(pointValuesExpression));
    if (!selectedFeatureOptions.empty()) {
        auto switches = JsValue::Dict();
        for (auto const& [channelId, option] : selectedFeatureOptions)
            switches.set(channelId, JsValue(option));
        result.set("selectedFeatureOptions", switches);
    }
    return *result;
}

}  // namespace erdblick
