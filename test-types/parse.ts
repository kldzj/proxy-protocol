import type * as main from '@kldzj/proxy-protocol';
import { parse, type Endpoint, type ParseResult, type ProxyHeader, type Tlv } from '@kldzj/proxy-protocol/parse';

declare const bytes: Uint8Array;
const result: ParseResult = parse(bytes);
// @ts-expect-error only a header result has a header
void result.header;
if (result.kind === 'header') {
  const parsed: [ProxyHeader, number] = [result.header, result.length];
  const source: Endpoint | undefined = result.header.source;
  const tlv: Tlv | undefined = result.header.tlvs[0];
  void [parsed, source, tlv];
}
if (result.kind === 'more') {
  const needed: number = result.needed;
  // @ts-expect-error needed is a number
  const notNeeded: string = result.needed;
  void [needed, notNeeded];
}
if (result.kind === 'broken') {
  const code: 'malformed' | 'checksum' = result.code;
  const codes: (typeof result.code)[] = ['malformed', 'checksum'];
  const message: string = result.message;
  void [code, codes, message];
}
// @ts-expect-error parse takes bytes, not text
parse('PROXY UNKNOWN\r\n');
void parse(Buffer.alloc(0));

// the entry's types are the main export's
declare const entry: [ParseResult, ProxyHeader, Endpoint, Tlv];
declare const fromMain: [main.ParseResult, main.ProxyHeader, main.Endpoint, main.Tlv];
const toMain: [main.ParseResult, main.ProxyHeader, main.Endpoint, main.Tlv] = entry;
const toEntry: [ParseResult, ProxyHeader, Endpoint, Tlv] = fromMain;
const same: typeof main.parse = parse;
void [toMain, toEntry, same];
