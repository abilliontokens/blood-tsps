// Golden "bas": archive 32 (RS2.bas; on the OSRS cache that archive holds
// hitsplat bytes, decoded here directly so both sides exercise the same
// partial-decode path) decoded as BasType, every file id.
import { makeConfigDriver } from "./config-rest-lib";

export default makeConfigDriver("bas", 32, "rs/config/bastype/BasType.ts", "BasType");
