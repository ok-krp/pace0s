import assert from "node:assert/strict";
import {
  getOllamaTargetAddressSpace,
  isAllowedOllamaHostname,
  isPrivateIpv4,
  isPrivateIpv6,
} from "../src/lib/local-network.ts";

for (const address of ["10.0.0.2", "10.255.255.254", "172.16.0.1", "172.31.255.254", "192.168.1.12"]) {
  assert.equal(isPrivateIpv4(address), true, address + " must be accepted as private IPv4");
  assert.equal(isAllowedOllamaHostname(address), true);
  assert.equal(getOllamaTargetAddressSpace(address), "local");
}

for (const address of ["8.8.8.8", "172.15.0.1", "172.32.0.1", "192.169.1.1", "169.254.1.2", "0.0.0.0", "192.168.1.999", "192.168.01.1"]) {
  assert.equal(isPrivateIpv4(address), false, address + " must not be accepted as private IPv4");
  assert.equal(isAllowedOllamaHostname(address), false);
}

for (const address of ["[fc00::1]", "[fd12:3456::1]", "fdff:ffff::1"]) {
  assert.equal(isPrivateIpv6(address), true, address + " must be accepted as IPv6 ULA");
  assert.equal(isAllowedOllamaHostname(address), true);
  assert.equal(getOllamaTargetAddressSpace(address), "local");
}

for (const address of ["[2001:4860:4860::8888]", "[fe80::1]", "[::2]"]) {
  assert.equal(isPrivateIpv6(address), false, address + " must not be accepted as IPv6 ULA");
  assert.equal(isAllowedOllamaHostname(address), false);
}

for (const address of ["localhost", "127.0.0.1", "[::1]"]) {
  assert.equal(isAllowedOllamaHostname(address), true);
  assert.equal(getOllamaTargetAddressSpace(address), "loopback");
}

console.log("local-ai-network-test: PASS");
