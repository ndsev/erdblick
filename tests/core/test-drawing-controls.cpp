#include <catch2/catch_test_macros.hpp>
#include <catch2/catch_approx.hpp>
#include "erdblick/drawing.h"

using namespace erdblick;
using Json = nlohmann::json;

/** A small nonplanar polygon keeps independent heights and permits qualified curve splitting. */
static Json polygonControls()
{
    return {{"version",2},{"kind","polygon"},{"points",{{0,0,20},{.002,0,40},{.002,.002,60},{0,.002,30}}},
        {"measurements",{{"angles",true},{"area",true},{"perimeter",true}}}};
}

/** Build a canonical feature through the same native evaluator used by structured insertion. */
static Json controlFeature(Json const& author)
{
    auto shape=evaluateDrawingShape(author);
    return {{"type","Feature"},{"properties",Json::object()},{"geometry",shape["geometry"]},
        {"erdblick:drawing",shape["authoring"]}};
}

TEST_CASE("Polygon curves include closing edges, cyclic angles and one sampled measurement boundary", "[drawing][controls]")
{
    auto author=editDrawingControls(polygonControls(),{{"type","curve"},{"index",3},{"enabled",true}});
    author["curves"]["3"][0]={-.0004,.0015,28};
    author["curves"]["3"][1]={-.0004,.0005,24};
    REQUIRE(drawingPathSegmentCount(author)==4);
    auto edge=drawingPathSegment(author,3);
    CHECK(edge["start"]==author["points"][3]);
    CHECK(edge["end"]==author["points"][0]);
    CHECK(edge["position"][0].get<double>()<0);
    auto ground=evaluateDrawingShape(author,nullptr,"ground");
    auto physical=evaluateDrawingShape(author,nullptr,"physical");
    CHECK(ground["geometry"]==physical["geometry"]);
    CHECK(ground["metrics"]["anglesDegrees"].size()==4);
    CHECK(physical["metrics"]["anglesDegrees"].size()==4);
    CHECK(physical["metrics"]["areaSquareMeters"].get<double>()>ground["metrics"]["areaSquareMeters"].get<double>());
    CHECK(ground["geometry"]["coordinates"][0].front()==ground["geometry"]["coordinates"][0].back());
    auto nearest=Json::parse(drawingEvaluate(Json{{"action","segment"},{"authoring",author},{"position",edge["position"]}}.dump()));
    CHECK(nearest["index"]==3);
    CHECK(Json::parse(drawingEvaluate(Json{{"action","segment-handles"},{"authoring",author}}.dump())).size()==4);
}

TEST_CASE("Closing curve splitting and first-vertex deletion preserve cyclic indices", "[drawing][controls]")
{
    auto author=editDrawingControls(polygonControls(),{{"type","curve"},{"index",3}});
    auto split=editDrawingControls(author,{{"type","insertVertex"},{"index",3}});
    REQUIRE(split["points"].size()==5);
    REQUIRE(split["curves"].contains("3"));
    REQUIRE(split["curves"].contains("4"));
    CHECK(split["points"][0]==author["points"][0]);
    CHECK(evaluateDrawingShape(split)["metrics"]["perimeterMeters"].get<double>()==
        Catch::Approx(evaluateDrawingShape(author)["metrics"]["perimeterMeters"].get<double>()).margin(.02));
    for(size_t i=0;i<3;++i)author=editDrawingControls(author,{{"type","curve"},{"index",i}});
    auto removed=editDrawingControls(author,{{"type","deleteVertex"},{"index",0}});
    REQUIRE(removed["points"].size()==3);
    CHECK(removed["curves"].size()==2);
    CHECK(removed["curves"]["0"]==author["curves"]["1"]);
    CHECK(removed["curves"]["1"]==author["curves"]["2"]);
    CHECK_FALSE(removed["curves"].contains("2"));
    auto last=editDrawingControls(author,{{"type","deleteVertex"},{"index",3}});
    CHECK(last["curves"].size()==2);
    CHECK(last["curves"]["0"]==author["curves"]["0"]);
    CHECK(last["curves"]["1"]==author["curves"]["1"]);
    REQUIRE_NOTHROW(evaluateDrawingShape(removed));
}

TEST_CASE("Authored closure normalizes once and ambiguous extra edges are rejected", "[drawing][controls]")
{
    auto author=polygonControls();
    author["points"].push_back(author["points"][0]);
    CHECK(normalizeDrawingControls(author));
    CHECK(author["points"].size()==4);
    CHECK_FALSE(normalizeDrawingControls(author));
    author["points"].push_back(author["points"][0]);
    author["curves"]["4"]={{0,0,0},{0,0,0}};
    CHECK_THROWS(normalizeDrawingControls(author));
}

TEST_CASE("Semantic controls preserve ordinary rings and expose exact canonical closure targets", "[drawing][controls]")
{
    DrawingSource source("control-rings");
    auto feature=Json::parse(R"({"type":"Feature","properties":{},"geometry":{"type":"Polygon","coordinates":[[[0,0,12],[0.002,0,30],[0.002,0.002,8],[0,0,12]],[[0.001,0.0005,12],[0.0015,0.0005,12],[0.0015,0.001,12],[0.001,0.0005,12]]]}})");
    feature["properties"]["large"]=uint64_t{9007199254740993};
    source.replace(feature.dump());
    auto rows=Json::parse(source.rows(0,1));
    auto request=Json{{"id",rows[0]["id"]},{"controls",true},{"targetPath","/geometry/coordinates/1/3"}};
    auto page=Json::parse(source.branch(request.dump()));
    REQUIRE(page["entries"].size()==1);
    CHECK(page["entries"][0]["path"]=="/geometry/coordinates/1/0");
    CHECK(page["entries"][0]["fields"][0]["values"][2]=="12");
    CHECK(page["curves"]==false);
    CHECK(Json::parse(source.source())["properties"]["large"]==uint64_t{9007199254740993});
    request["revision"]=0;
    CHECK_THROWS(source.branch(request.dump()));
}

TEST_CASE("Control pages bound the full response and target control pairs without feature copies", "[drawing][controls]")
{
    auto author=Json{{"version",2},{"kind","polyline"},{"points",Json::array()},{"curves",Json::object()}};
    for(size_t i=0;i<150;++i)author["points"].push_back({i*.00001,0,20});
    for(size_t i=0;i<149;++i)author=editDrawingControls(author,{{"type","curve"},{"index",i}});
    auto feature=controlFeature(author);
    auto request=Json{{"id","1"},{"revision",2},{"count",100}};
    auto page=drawingControlPage(feature,request);
    CHECK(page.dump().size()<=65536);
    CHECK(page["entries"].size()<=100);
    CHECK_FALSE(page["nextOffset"].is_null());
    request["targetPath"]="/erdblick:drawing/curves/148/1";
    page=drawingControlPage(feature,request);
    REQUIRE(page["entries"].size()==1);
    CHECK(page["entries"][0]["fields"].size()==2);
    CHECK(page["entries"][0]["targets"].size()==3);
    CHECK(page["entries"][0]["curve"]["index"]==148);
    CHECK(drawingControlHandles(feature).size()==150+149*3);
    feature["erdblick:drawing"]="foreign";
    CHECK_FALSE(drawingControlPage(feature,{{"id","1"}})["curves"].get<bool>());
}

TEST_CASE("Ellipse coordinate descriptors keep altitude peers in the same exact transaction", "[drawing][controls]")
{
    auto feature=controlFeature({{"version",2},{"kind","ellipse"},{"points",{{0,0,20},{.001,.001,20}}}});
    auto page=drawingControlPage(feature,{{"id","1"}});
    REQUIRE(page["entries"].size()==2);
    CHECK(page["entries"][0]["fields"][0]["altitudePeers"]==Json::array({"/erdblick:drawing/points/1/2"}));
    CHECK(page["entries"][1]["fields"][0]["altitudePeers"]==Json::array({"/erdblick:drawing/points/0/2"}));
    CHECK(page["entries"][0]["targets"][0]["altitudePeers"]==page["entries"][0]["fields"][0]["altitudePeers"]);
    DrawingSource source("ellipse-fields");source.replace(feature.dump());
    const auto id=Json::parse(source.rows(0,1))[0]["id"];
    source.editObjects(Json{{"revision",Json::parse(source.describe())["revision"]},{"operations",Json::array({
        {{"type","setExact"},{"id",id},{"path","/erdblick:drawing/points/1"},{"text","[0.001,0.001,25.25]"}}})}}.dump());
    auto points=Json::parse(source.object(id))["feature"]["erdblick:drawing"]["points"];
    CHECK(points[0][2]==25.25);CHECK(points[1][2]==25.25);
    DrawingSource preview("ellipse-preview");
    for (auto index : {0, 1}) {
        Json request={{"feature",feature},{"edit",{{"path","/erdblick:drawing/points/"+std::to_string(index)},
            {"position",index==0?Json::array({0,0,25.25}):Json::array({.001,.001,25.25})}}},
            {"visible",true},{"color","#336699"}};
        auto reply=Json::parse(preview.preview(request.dump()));
        auto accepted=Json::parse(source.object(id))["metrics"];
        CHECK(reply["metrics"]["areaSquareMeters"].get<double>()==Catch::Approx(accepted["areaSquareMeters"].get<double>()).margin(1e-7));
        CHECK(reply["metrics"]["perimeterMeters"].get<double>()==Catch::Approx(accepted["perimeterMeters"].get<double>()).margin(1e-7));
    }
}
