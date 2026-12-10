### Dependencies via CPM

# The small C implementation supplies robust inverse/direct geodesics without
# pulling projection databases, filesystem support, or the full GeographicLib.
if (NOT TARGET erdblick-geodesic)
  CPMAddPackage(
    NAME erdblick-geodesic-source
    GITHUB_REPOSITORY geographiclib/geographiclib-c
    GIT_TAG v2.2
    DOWNLOAD_ONLY YES)
  add_library(erdblick-geodesic STATIC
    "${erdblick-geodesic-source_SOURCE_DIR}/src/geodesic.c")
  target_include_directories(erdblick-geodesic PUBLIC
    "${erdblick-geodesic-source_SOURCE_DIR}/src")
endif()

# The product Emscripten SDK lacks floating-point std::from_chars.
if (NOT TARGET FastFloat::fast_float)
  CPMAddPackage(
    NAME fast_float
    GITHUB_REPOSITORY fastfloat/fast_float
    GIT_TAG v9.0.0
    OPTIONS "FASTFLOAT_INSTALL OFF")
endif()

set(ERDBLICK_MAPGET_SOURCE_DIR "" CACHE PATH
  "Local mapget source directory to use instead of fetching from Git.")

if (NOT DEFINED SIMFIL_DEFAULT_VECTOR_COLUMN_STORAGE)
  set(SIMFIL_DEFAULT_VECTOR_COLUMN_STORAGE ON CACHE BOOL
    "Default simfil::Buffer storage policy to vector_byte_storage")
endif()

if (NOT TARGET yaml-cpp)
  CPMAddPackage(
    URI "gh:jbeder/yaml-cpp#yaml-cpp-0.9.0"
    GIT_SHALLOW OFF
    OPTIONS
      "YAML_CPP_BUILD_TESTS OFF"
      "YAML_CPP_BUILD_TOOLS OFF"
      "YAML_CPP_BUILD_CONTRIB OFF")
endif()

if (NOT TARGET mapget-model)
  set(_erdblick_mapget_source_dir "${ERDBLICK_MAPGET_SOURCE_DIR}")
  if ("${_erdblick_mapget_source_dir}" STREQUAL ""
      AND EXISTS "${CMAKE_CURRENT_LIST_DIR}/../../mapget/CMakeLists.txt")
    set(_erdblick_mapget_source_dir "${CMAKE_CURRENT_LIST_DIR}/../../mapget")
  endif()

  if (NOT "${_erdblick_mapget_source_dir}" STREQUAL "")
    message(STATUS "Using local mapget from ${_erdblick_mapget_source_dir}")
    CPMAddPackage(
      NAME mapget
      SOURCE_DIR "${_erdblick_mapget_source_dir}"
      OPTIONS
        "MAPGET_WITH_WHEEL OFF"
        "MAPGET_WITH_SERVICE OFF"
        "MAPGET_WITH_HTTPLIB OFF"
        "MAPGET_ENABLE_TESTING OFF"
        "MAPGET_BUILD_EXAMPLES OFF"
        "MAPGET_VALIDATE_MODEL_COLUMNS OFF")
  else()
    CPMAddPackage(
      NAME mapget
      GIT_REPOSITORY "https://github.com/ndsev/mapget.git"
      GIT_TAG "2ab716554da3713787d941c6e077d1414b21bf4f"
      GIT_SHALLOW OFF
      OPTIONS
        "MAPGET_WITH_WHEEL OFF"
        "MAPGET_WITH_SERVICE OFF"
        "MAPGET_WITH_HTTPLIB OFF"
        "MAPGET_ENABLE_TESTING OFF"
        "MAPGET_BUILD_EXAMPLES OFF"
        "MAPGET_VALIDATE_MODEL_COLUMNS OFF")
  endif()
endif()

if (NOT TARGET mapbox-earcut)
  CPMAddPackage(
    NAME mapbox-earcut-source
    GITHUB_REPOSITORY mapbox/earcut.hpp
    GIT_TAG v2.2.4
    DOWNLOAD_ONLY YES)
  add_library(mapbox-earcut INTERFACE)
  target_include_directories(
    mapbox-earcut
    INTERFACE "${mapbox-earcut-source_SOURCE_DIR}/include")
endif()

if (NOT CMAKE_SYSTEM_NAME STREQUAL "Emscripten" AND NOT TARGET Catch2::Catch2WithMain)
  CPMAddPackage(
    URI "gh:catchorg/Catch2@3.3.2"
    OPTIONS
      "CATCH_INSTALL_DOCS OFF"
      "CATCH_INSTALL_EXTRAS OFF")

  if (Catch2_SOURCE_DIR)
    list(APPEND CMAKE_MODULE_PATH "${Catch2_SOURCE_DIR}/extras")
  endif()
endif()
