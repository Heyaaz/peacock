export const CloseCode = {
  Normal: 1000,
  GoingAway: 1001,
  ProtocolError: 1002,
  UnsupportedData: 1003,
  MessageTooBig: 1009,
  InternalError: 1011,
  CryptoFailure: 4400,
  UnknownDevice: 4401,
  RelayProtocolError: 4402,
  RelayAuthFailed: 4403,
  HostOffline: 4404,
  IdleTimeout: 4408,
  UplinkReplaced: 4409,
  PairSlotUnknown: 4410,
  MeshCodeRefused: 4411,
  PassRefused: 4412,
  RateLimited: 4429,
} as const;
export type CloseCode = (typeof CloseCode)[keyof typeof CloseCode];

export function sendableCloseCode(code: number): number {
  return code === CloseCode.Normal || (code >= 3000 && code <= 4999) ? code : CloseCode.Normal;
}
