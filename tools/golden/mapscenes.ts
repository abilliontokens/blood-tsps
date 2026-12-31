// Golden "mapscenes": archive 34 (RS2.mapScenes; on the OSRS cache that
// archive holds struct bytes, decoded here directly so both sides
// exercise the same decode path), every file id.
import { makeConfigDriver } from "./config-rest-lib";

export default makeConfigDriver("mapscenes", 34, "rs/config/mapscenetype/MapSceneType.ts", "MapSceneType");
