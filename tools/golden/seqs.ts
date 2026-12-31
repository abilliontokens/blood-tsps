// Golden "seqs": DAT2 config archive 12 (seqs), every id.
import { makeConfigDriver } from "./config-rest-lib";

export default makeConfigDriver("seqs", 12, "rs/config/seqtype/SeqType.ts", "SeqType");
