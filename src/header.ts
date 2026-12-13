/** What the visitor connected from, or to: an IP address and port, or a Unix socket path. */
export type Endpoint = { address: string; port: number } | { path: string };

/** A TLV as it came off the wire. */
export type Tlv = { type: number; value: Buffer };

/** The parsed PROXY protocol header of a connection. */
export interface ProxyHeader {
  version: 1 | 2;
  command: 'proxy' | 'local';
  /** The family the header declares. A v1 line's addresses keep their own family, which may differ. */
  family: 'ipv4' | 'ipv6' | 'unix' | 'unspec';
  transport: 'tcp' | 'udp' | 'unspec';
  /** The visitor. */
  source?: Endpoint;
  /** What the visitor connected to. */
  destination?: Endpoint;
  /** For example `h2`. */
  alpn?: string;
  /** The server name the client sent (SNI). */
  authority?: string;
  /** Up to 128 bytes. */
  uniqueId?: Buffer;
  netns?: string;
  tls?: {
    /** The client connected over TLS (PP2_CLIENT_SSL). */
    encrypted: boolean;
    /** PP2_CLIENT_CERT_CONN. */
    certInConnection: boolean;
    /** PP2_CLIENT_CERT_SESS. */
    certInSession: boolean;
    /** The visitor sent a client certificate over TLS and the proxy verified it. Needs PP2_CLIENT_SSL, a certificate bit, and `verifyResult` 0. */
    certVerified: boolean;
    /** The raw verify field. */
    verifyResult: number;
    /** For example `TLSv1.3`. */
    version?: string;
    commonName?: string;
    cipher?: string;
    signatureAlgorithm?: string;
    keyAlgorithm?: string;
    /** For example `secp256r1`. */
    group?: string;
    /** For example `rsa_pss_rsae_sha256`. */
    signatureScheme?: string;
    /** The client certificate, DER. */
    certificate?: Buffer;
  };
  aws?: { vpceId: string };
  azure?: { linkId: number };
  gcp?: { pscConnectionId: string };
  /** Every top-level TLV, decoded or not. */
  tlvs: readonly Tlv[];
}
