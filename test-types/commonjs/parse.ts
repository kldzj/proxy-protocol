import { parse, type ParseResult, type ProxyHeader } from '@kldzj/proxy-protocol/parse';

const result: ParseResult = parse(Buffer.from('PROXY UNKNOWN\r\n', 'latin1'));
const header: ProxyHeader | undefined = result.kind === 'header' ? result.header : undefined;
const needed: number | undefined = result.kind === 'more' ? result.needed : undefined;
void [header, needed];
