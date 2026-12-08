#pragma once

#include <functional>
#include <string_view>

namespace erdblick
{
/** Look up owned string keys directly with the views returned by mapget. */
struct TransparentStringHash {
    using is_transparent = void;
    std::size_t operator()(std::string_view text) const noexcept {
        return std::hash<std::string_view>{}(text);
    }
};
}
