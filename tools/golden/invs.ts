// Golden "invs": DAT2 config archive 5 (inv), every id.
import { makeConfigDriver } from "./config-rest-lib";

export default makeConfigDriver("invs", 5, "rs/config/invtype/InvType.ts", "InvType");
