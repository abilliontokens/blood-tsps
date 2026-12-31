// Golden "dbtables": OSRS config archive 39 (dbTable) via loadDbTable, every id.
import { makeDbDriver, writeDbTable } from "./config-rest-lib";

export default makeDbDriver("dbtables", 39, writeDbTable);
