// Ad reference codes carried in the pre-filled first message of the WhatsApp ads ("... (Ref R13)").
// Meta does not always send a referral with the first message; the code still names the ad.
// Ad ids only (no customer data). Add a line when a new WhatsApp ad gets a code.
export const WHATSAPP_REF_CODES = Object.freeze({
  R13: "120250382435530743",
  R2: "120250382429330743",
  L2: "120250382429970743",
  K2: "120250382430340743",
  O2: "120250382431360743",
  K13: "120250382436400743",
  O13: "120250382436920743",
  RS: "120250382432920743",
  KS: "120250382434950743",
  OS: "120250382433340743",
  S2: "120250237809460743",
  S3: "120250382438100743",
  BI: "120250614996270743",
  OP: "120250237809450743",
  SC: "120250237809430743",
  V1: "120250382437400743",
  IB: "120250997103890743",
  IK: "120250997104050743",
});

const REF = /\(Ref ([A-Za-z0-9]{2,4})\)/i;

/** The ad id named by a "(Ref XX)" code in a message body, or null. */
export function adIdFromRefCode(body) {
  if (typeof body !== "string") return null;
  const match = REF.exec(body);
  if (!match) return null;
  const id = WHATSAPP_REF_CODES[match[1].toUpperCase()];
  return typeof id === "string" ? id : null;
}
