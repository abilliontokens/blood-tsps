// Golden "dbrows": OSRS config archive 38 (dbRow) via loadDbRow, every id.
import { makeDbDriver, writeDbRow } from "./config-rest-lib";

export default makeDbDriver("dbrows", 38, writeDbRow);
