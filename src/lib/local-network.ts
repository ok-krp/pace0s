/**
 * Conservative address checks for an optional browser-to-PC Ollama connection.
 * Only loopback and RFC1918/ULA literals are allowed; public hosts are rejected.
 */
export function isPrivateIpv4(hostname: string): boolean {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^(0|[1-9]\d{0,2})$/.test(part))) return false;
  const octets = parts.map(Number);
  if (octets.some((part) => part < 0 || part > 255)) return false;
  const [first, second] = octets;
  return first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168);
}

export function isPrivateIpv6(hostname: string): boolean {
  const address = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // RFC 4193 Unique Local Addresses (fc00::/7); public IPv6 is rejected.
  return /^f[cd][0-9a-f]{2}:/i.test(address);
}

export function isLoopbackHostname(hostname: string): boolean {
  const value = hostname.toLowerCase();
  return value === "localhost" || value === "127.0.0.1" || value === "::1" || value === "[::1]";
}

export function isAllowedOllamaHostname(hostname: string): boolean {
  return isLoopbackHostname(hostname) || isPrivateIpv4(hostname) || isPrivateIpv6(hostname);
}

export function getOllamaTargetAddressSpace(hostname: string): "local" | "loopback" {
  return isPrivateIpv4(hostname) || isPrivateIpv6(hostname) ? "local" : "loopback";
}
