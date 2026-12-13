// `import '@kldzj/proxy-protocol/socket-properties'` types the properties the library sets on sockets. It runs nothing.
export {};

// @types/node 22 and 24 declare Socket in 'net' and later versions in 'node:net', each re-exporting it from the other.
// An augmentation of either merges into the class, while augmenting both fails from @types/node 25 on.
declare module 'net' {
  interface Socket {
    /** The visitor's address, from a PROXY protocol header with IP addresses. */
    clientAddress?: string;
    /** The visitor's port, from a PROXY protocol header with IP addresses. */
    clientPort?: number;
    /**
     * The address the visitor connected to, usually the load balancer's, from a PROXY protocol header with IP
     * addresses.
     */
    proxyAddress?: string;
    /** The port the visitor connected to, usually the load balancer's, from a PROXY protocol header with IP addresses. */
    proxyPort?: number;
  }
}
